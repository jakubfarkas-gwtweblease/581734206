"""Two public search pages, encrypted outbox, one delivery writer."""
import argparse
import asyncio
import base64
import datetime as dt
import json
import logging
import os
import time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlparse, parse_qs, urlencode, urlunparse
from zoneinfo import ZoneInfo

import aiohttp
from bs4 import BeautifulSoup
from vault import key_from_text, seal, unseal

TZ = ZoneInfo('Europe/Vienna')
LOG = logging.getLogger('monitor')
HEADER = '🔔‼️Willhaben NOVY INZERAT ‼️🔔'


def utcnow():
    return dt.datetime.now(dt.timezone.utc)


def timestamp(value):
    try:
        try:
            result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            result = dt.datetime.strptime(value, '%Y-%m-%dT%H:%M:%S%z')
        if result.tzinfo is None:
            raise ValueError()
        return result
    except (ValueError, AttributeError):
        raise ValueError('invalid_publication_date') from None


def attrs(ad):
    return {a['name']: a['values'][0] for a in ad.get('attributes', {}).get('attribute', [])
            if a.get('values')}


def free(a):
    try:
        return (a.get('PRICE_FOR_DISPLAY', '').strip().lower() == 'zu verschenken'
                and Decimal(a['PRICE/AMOUNT']) == 0)
    except (KeyError, InvalidOperation):
        return False


def allowed(url):
    p = urlparse(url)
    return (p.scheme == 'https' and p.hostname == 'www.willhaben.at'
            and p.path.startswith('/iad/kaufen-und-verkaufen/') and not p.username)


def page_props(html):
    soup = BeautifulSoup(html, 'html.parser')
    node = soup.select_one('script#__NEXT_DATA__')
    if node is None:
        raise ValueError('unexpected_source_page')
    try:
        return json.loads(node.string)['props']['pageProps']
    except (KeyError, TypeError, json.JSONDecodeError):
        raise ValueError('unexpected_source_data') from None


def parse_search(html, url):
    try:
        result = page_props(html)['searchResult']
        rows = result['advertSummaryList']['advertSummary']
        if result['rowsFound'] > 0 and not rows:
            raise ValueError('empty_source_data')
        selected = [x['id'] for x in result['sortOrderList']['contextLink'] if x.get('selected')]
        if selected != ['published.descending']:
            raise ValueError('source_not_sorted_by_date')
        # Never quietly process a truncated server response as a complete page.
        if len(rows) < result['rowsReturned']:
            raise ValueError('truncated_source_data')
        ads = []
        for row in rows:
            a = attrs(row)
            if not free(a) or a.get('COUNTRY') != 'Österreich':
                continue
            link = 'https://www.willhaben.at/iad/' + a.get('SEO_URL', '')
            if not allowed(link) or '/d/' not in link:
                raise ValueError('invalid_ad_link')
            ads.append({'id': str(row['id']), 'url': link,
                        'published': timestamp(a['PUBLISHED_String']).isoformat()})
        # Only carry the observed next page number, never a service/API hostname.
        next_page = None
        for item in result.get('pagingLinksList', {}).get('contextLink', []):
            if item.get('description') == 'nextLink':
                page = parse_qs(urlparse(item['uri']).query).get('page', [''])[0]
                if not page.isdigit():
                    raise ValueError('invalid_pagination')
                p = urlparse(url); q = parse_qs(p.query); q['page'] = [page]
                next_page = urlunparse(p._replace(query=urlencode(q, doseq=True)))
        return ads, next_page
    except (KeyError, TypeError):
        raise ValueError('unexpected_search_schema') from None


def parse_detail(html, candidate):
    try:
        ad = page_props(html)['advertDetails']; a = attrs(ad)
        if str(ad['id']) != candidate['id']:
            raise ValueError('ad_identity_mismatch')
        if not free(a):
            return None
        # First publication, not update/bump time: old refreshed ads are excluded.
        published = timestamp(ad['firstPublishedDate'])
        text = BeautifulSoup(a['DESCRIPTION'], 'html.parser').get_text('\n', strip=True)
        return {**candidate, 'title': ad['description'], 'description': text,
                'published': published.isoformat(), 'price': '0 € · zu verschenken'}
    except (KeyError, TypeError):
        raise ValueError('unexpected_detail_schema') from None


def eligible(ad, cutoff, at=None):
    at = at or utcnow()
    published = timestamp(ad['published'])
    return (published >= timestamp(cutoff) and published <= at
            and published.astimezone(TZ).date() == at.astimezone(TZ).date())


def display_time(value):
    value = timestamp(value) if isinstance(value, str) else value
    return value.astimezone(TZ).strftime('%d.%m.%Y %H:%M:%S')


def message_parts(ad):
    text = (f"{HEADER}\n\n{ad['title']}\n\n{ad['description']}\n\n{ad['price']}"
            f"\n\nČas pridania inzerátu: {display_time(ad['published'])}"
            f"\n\n{ad['url']}")
    # Count Telegram's UTF-16 units, preserve every character in long descriptions.
    parts, chunk, size = [], '', 0
    for char in text:
        width = len(char.encode('utf-16-le')) // 2
        if size + width > 3900:
            parts.append(chunk); chunk, size = '', 0
        chunk += char; size += width
    if chunk:
        parts.append(chunk)
    return parts


class State:
    def __init__(self, session, repo, token, key):
        self.session, self.key = session, key
        self.url = f'https://api.github.com/repos/{repo}/contents/checkpoint.json'
        self.branch = 'memory'
        self.headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json'}
        self.sha = None
        self.data = None
        self.lock = asyncio.Lock()
        self.dirty = False

    async def restore(self, initial=False):
        async with self.session.get(self.url, headers=self.headers, params={'ref': self.branch}) as r:
            if r.status == 404 and initial:
                self.data = {'schema': 1, 'active': False, 'cutoff': utcnow().isoformat(), 'seen': {},
                             'outbox': {}, 'health': {}, 'cooldown_until': 0}
                self.dirty = True
                await self.save()
                return
            if r.status != 200:
                raise RuntimeError('state_unavailable')
            body = await r.json()
        self.sha = body['sha']
        self.data = unseal(base64.b64decode(body['content']), self.key)
        if self.data.get('schema') != 1 or not self.data.get('cutoff'):
            raise RuntimeError('invalid_state')

    async def save(self):
        raw = seal(self.data, self.key)
        body = {'message': 'Checkpoint', 'content': base64.b64encode(raw).decode(), 'branch': self.branch}
        if self.sha:
            body['sha'] = self.sha
        async with self.session.put(self.url, headers=self.headers, json=body) as r:
            if r.status not in (200, 201):
                raise RuntimeError('state_write_failed')
            self.sha = (await r.json())['content']['sha']
        self.dirty = False


class Source:
    def __init__(self, session, state):
        self.session, self.state = session, state
        self.semaphore = asyncio.Semaphore(2)
        self.detail_queued = set()

    async def fetch(self, url):
        if not allowed(url):
            raise ValueError('invalid_source_url')
        if time.time() < self.state.data.get('cooldown_until', 0):
            raise RuntimeError('source_cooldown')
        async with self.semaphore:
            async with self.session.get(url, headers={'User-Agent': 'Mozilla/5.0'},
                                        allow_redirects=False) as r:
                if r.status in (403, 429):
                    self.state.data['cooldown_until'] = time.time() + 300
                    self.state.dirty = True
                    raise RuntimeError('source_cooldown')
                if r.status != 200:
                    raise RuntimeError('source_http_error')
                return await r.text()


async def poll_search(source, search, state, pending, probe=False):
    url, visited = search['url'], set()
    for _ in range(50):
        if not url or url in visited:
            if url:
                raise ValueError('pagination_loop')
            break
        visited.add(url)
        ads, nxt = parse_search(await source.fetch(url), url)
        for ad in ads:
            if not probe and ad['id'] not in state.data['seen']:
                async with state.lock:
                    if timestamp(ad['published']) >= timestamp(state.data['cutoff']) - dt.timedelta(hours=2):
                        state.data.setdefault('details', {})[ad['id']] = ad
                        if ad['id'] not in source.detail_queued:
                            source.detail_queued.add(ad['id'])
                            await pending.put(ad)
                    state.data['seen'][ad['id']] = ad['published']
                    state.dirty = True
        # Pagination reaches past the cutoff or today. Summary timestamps have a
        # source offset inconsistency, so retain a two-hour margin; detail decides.
        boundary = max(timestamp(state.data['cutoff']) - dt.timedelta(hours=2),
                       utcnow().astimezone(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
                       - dt.timedelta(hours=2))
        if not ads or all(timestamp(a['published']) < boundary for a in ads):
            break
        url = nxt
    else:
        raise ValueError('pagination_limit')


async def poll_loop(source, search, state, pending, stop, period, probe):
    previous, intervals, durations, errors = None, [], [], 0
    health = state.data['health'].setdefault(search['id'], {})
    while not stop.is_set():
        start = time.monotonic()
        try:
            await poll_search(source, search, state, pending, probe)
            finished = time.monotonic()
            if previous is not None:
                intervals.append(finished - previous)
            previous = finished
            durations.append(finished - start)
            health.update(last_success=utcnow().isoformat(), error=None,
                          cycles=health.get('cycles', 0) + 1,
                          interval_seconds=intervals[-1] if intervals else None)
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, RuntimeError) as e:
            previous = None; errors += 1
            health.update(error=str(e) if isinstance(e, (ValueError, RuntimeError)) else 'network_error',
                          last_failure=utcnow().isoformat())
            LOG.warning('Search unavailable; retry will respect cooldown')
        state.dirty = True
        try:
            await asyncio.wait_for(stop.wait(), max(0.1, period - (time.monotonic() - start)))
        except asyncio.TimeoutError:
            pass
    return {'intervals': intervals, 'durations': durations, 'errors': errors}


async def detail_loop(source, state, pending, stop):
    while not stop.is_set() or not pending.empty():
        try:
            ad = await asyncio.wait_for(pending.get(), 1)
        except asyncio.TimeoutError:
            continue
        try:
            detail = parse_detail(await source.fetch(ad['url']), ad)
            async with state.lock:
                if detail and eligible(detail, state.data['cutoff']):
                    state.data['outbox'].setdefault(ad['id'],
                        {'ad': detail, 'parts': message_parts(detail), 'next': 0, 'state': 'pending'})
                    await state.save()  # Durable BEFORE any Telegram request.
                state.data.setdefault('details', {}).pop(ad['id'], None)
                state.dirty = True
        except (aiohttp.ClientError, asyncio.TimeoutError, RuntimeError, ValueError):
            # Persist a retry candidate; a temporary detail failure never loses it.
            async with state.lock:
                state.data.setdefault('details', {})[ad['id']] = ad
                state.dirty = True
        finally:
            source.detail_queued.discard(ad['id'])
            pending.task_done()


async def deliver(session, state):
    for item in list(state.data['outbox'].values()):
        if item['state'] == 'sent':
            continue
        if not eligible(item['ad'], state.data['cutoff']):
            item['state'] = 'expired'; state.dirty = True
            continue
        if item['state'] == 'expired' or item.get('retry_at', 0) > time.time():
            continue
        for i in range(item['next'], len(item['parts'])):
            if not eligible(item['ad'], state.data['cutoff']):
                item['state'] = 'expired'; await state.save(); break
            item.update(state='sending', retry_at=time.time() + 120)
            await state.save()
            try:
                # Generate after the durable checkpoint, immediately before sending.
                sent_at = utcnow()
                text = item['parts'][i] + '\n\nČas odoslania do Telegramu: ' + display_time(sent_at)
                async with session.post('https://api.telegram.org/bot' + os.environ['TELEGRAM_TOKEN'] + '/sendMessage',
                                        json={'chat_id': os.environ['CHAT_ID'], 'text': text,
                                              'link_preview_options': {'is_disabled': True}}) as r:
                    body = await r.json()
                    if r.status == 429:
                        item['retry_at'] = time.time() + body.get('parameters', {}).get('retry_after', 60)
                        await state.save(); break
                    if r.status != 200 or not body.get('ok'):
                        raise RuntimeError('telegram_rejected')
                item.setdefault('sent_at', {})[str(i)] = sent_at.isoformat()
                item.update(next=i + 1, state='sent' if i + 1 == len(item['parts']) else 'pending', retry_at=0)
                await state.save()
                await asyncio.sleep(1.1)
            except (aiohttp.ClientError, asyncio.TimeoutError, RuntimeError, ValueError):
                await state.save(); break


async def run(args):
    config = json.loads(Path('config.json').read_text())
    stop, pending = asyncio.Event(), asyncio.Queue()
    timeout = aiohttp.ClientTimeout(total=25)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        state = State(session, os.environ['GITHUB_REPOSITORY'], os.environ['GH_TOKEN'],
                      key_from_text(os.environ['STATE_KEY']))
        await state.restore(initial=args.initialize)
        source = Source(session, state)
        if args.mode == 'probe':
            for search in config['searches']:
                sample, _ = parse_search(await source.fetch(search['url']), search['url'])
                if sample:
                    checked = parse_detail(await source.fetch(sample[0]['url']), sample[0])
                    if checked is None:
                        raise ValueError('detail_probe_failed')
            LOG.info('Both search filters and full descriptions verified')
        if args.mode == 'live' and not state.data.get('active'):
            state.data.update(active=True, cutoff=utcnow().isoformat(), seen={}, details={}, outbox={})
            await state.save()
        if args.mode == 'live':
            for ad in state.data.get('details', {}).values():
                source.detail_queued.add(ad['id'])
                await pending.put(ad)
        tasks = [asyncio.create_task(poll_loop(source, search, state, pending, stop,
                                              config['poll_seconds'], args.mode == 'probe'))
                 for search in config['searches']]
        details = asyncio.create_task(detail_loop(source, state, pending, stop))
        deadline, saved = time.monotonic() + args.minutes * 60, time.monotonic()
        retried = time.monotonic()
        try:
            while time.monotonic() < deadline:
                if details.done():
                    await details
                    raise RuntimeError('detail_worker_stopped')
                for task in tasks:
                    if task.done():
                        await task
                        raise RuntimeError('search_worker_stopped')
                if args.mode == 'live' and time.monotonic() - retried >= 60:
                    for ad in list(state.data.get('details', {}).values()):
                        if ad['id'] not in source.detail_queued:
                            source.detail_queued.add(ad['id'])
                            await pending.put(ad)
                    retried = time.monotonic()
                async with state.lock:
                    if state.dirty and time.monotonic() - saved >= 60:
                        await state.save(); saved = time.monotonic()
                    if args.mode == 'live':
                        await deliver(session, state)
                await asyncio.sleep(1)
        finally:
            stop.set()
            results = await asyncio.gather(*tasks)
            await details
            async with state.lock:
                await state.save()
        if args.mode == 'probe':
            report = dict(zip([x['id'] for x in config['searches']], results))
            Path('probe.json').write_text(json.dumps(report))
            if any(r['errors'] or len(r['intervals']) < 3 or
                   not all(20 <= x <= 30 for x in r['intervals']) for r in results):
                raise RuntimeError('cadence_check_failed')
            LOG.info('Both searches passed source and cadence checks')
        LOG.info('Finished; encrypted state saved')


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['probe', 'live'], default='probe')
    parser.add_argument('--minutes', type=float, default=3)
    parser.add_argument('--initialize', action='store_true')
    try:
        asyncio.run(run(parser.parse_args()))
    except Exception:
        # No request URLs or private payloads in public logs.
        LOG.error('Run stopped safely; inspect encrypted state or probe result')
        raise SystemExit(1)
