"""Two public search pages, encrypted outbox, one delivery writer."""
import argparse
import asyncio
import base64
import datetime as dt
import json
import logging
import math
import os
import time
import traceback
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlparse, parse_qs, urlencode, urlunparse
from zoneinfo import ZoneInfo

import aiohttp
from bs4 import BeautifulSoup
from pacing import Pacing, SourceError, retry_after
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
    return value.astimezone(TZ).strftime('%H:%M:%S')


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


class StorageError(RuntimeError):
    """Only allow controlled error labels in public Actions logs."""


def reason(error):
    if isinstance(error, (SourceError, StorageError)):
        return str(error)
    if isinstance(error, asyncio.TimeoutError):
        return 'timeout'
    if isinstance(error, ValueError) and str(error) in {
        'invalid_publication_date', 'unexpected_source_page', 'unexpected_source_data',
        'empty_source_data', 'source_not_sorted_by_date', 'truncated_source_data',
        'invalid_ad_link', 'invalid_pagination', 'unexpected_search_schema',
        'ad_identity_mismatch', 'unexpected_detail_schema', 'pagination_loop',
        'pagination_limit', 'invalid_source_url', 'detail_probe_failed'
    }:
        return str(error)
    return type(error).__name__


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

    async def read(self, initial=False):
        for attempt in range(4):
            delay = 0
            try:
                async with self.session.get(self.url, headers=self.headers, params={'ref': self.branch}) as r:
                    if r.status == 404 and initial:
                        return None
                    if r.status == 200:
                        return await r.json()
                    delay = retry_after(r.headers.get('Retry-After'), time.time())
                    code = 'read_http_%d' % r.status
                    if r.status < 500 and r.status != 429 and not delay:
                        raise StorageError(code)
            except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as exc:
                code = 'read_' + reason(exc)
            if attempt == 3:
                raise StorageError(code)
            LOG.warning('State retry %s', code)
            await asyncio.sleep(max(2 ** attempt, delay))

    async def restore(self, initial=False):
        body = await self.read(initial)
        if body is None:
            self.data = {'schema': 1, 'active': False, 'cutoff': utcnow().isoformat(), 'seen': {},
                         'outbox': {}, 'health': {}}
            self.dirty = True
            await self.save()
            return
        self.sha = body['sha']
        self.data = unseal(base64.b64decode(body['content']), self.key)
        if self.data.get('schema') != 1 or not self.data.get('cutoff'):
            raise RuntimeError('invalid_state')

    async def save(self):
        raw = seal(self.data, self.key)
        body = {'message': 'Checkpoint', 'content': base64.b64encode(raw).decode(), 'branch': self.branch}
        if self.sha:
            body['sha'] = self.sha
        for attempt in range(5):
            delay = 0
            try:
                async with self.session.put(self.url, headers=self.headers, json=body) as r:
                    if r.status in (200, 201):
                        self.sha = (await r.json())['content']['sha']
                        break
                    code = 'write_http_%d' % r.status
                    delay = retry_after(r.headers.get('Retry-After'), time.time())
                    if r.status < 500 and r.status not in (409, 422, 429) and not delay:
                        raise StorageError(code)
            except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, KeyError) as exc:
                code = 'write_' + reason(exc)
            LOG.warning('State reconciliation %s', code)
            await asyncio.sleep(max(delay, 2 ** attempt))
            # A timeout may mean GitHub accepted the write but the ACK was lost.
            remote = await self.read(initial=not self.sha)
            if remote and base64.b64decode(remote['content']) == raw:
                self.sha = remote['sha']
                break
            if (remote or {}).get('sha') != self.sha:
                raise StorageError('state_conflict')
        else:
            raise StorageError(code)
        self.dirty = False


class Source:
    def __init__(self, session, state):
        self.session, self.state = session, state
        self.semaphore = asyncio.Semaphore(2)
        self.detail_queued = set()
        self.pacing = Pacing(state)

    async def fetch(self, url):
        if not allowed(url):
            raise ValueError('invalid_source_url')
        async with self.semaphore:
            self.pacing.check(url)
            async with self.session.get(url, headers={'User-Agent': 'Mozilla/5.0'},
                                        allow_redirects=False) as r:
                if r.status != 200:
                    raise self.pacing.failed(url, r.status, r.headers.get('Retry-After'))
                self.pacing.success(url)
                return await r.text()


async def poll_search(source, search, state, pending, probe=False):
    url, visited = search['url'], set()
    sid = search.get('id', 'test')
    key = state.data.get('heads', {}).get(sid, {})
    reconcile = time.time() >= key.get('recheck', 0)
    anchors = set() if reconcile else set(key.get('ids', []))
    top = []
    boundary = max(timestamp(state.data['cutoff']) - dt.timedelta(hours=2),
                   utcnow().astimezone(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
                   - dt.timedelta(hours=2))
    for _ in range(50):
        if not url or url in visited:
            if url:
                raise ValueError('pagination_loop')
            break
        visited.add(url)
        ads, nxt = parse_search(await source.fetch(url), url)
        if len(visited) == 1:
            top = [a['id'] for a in ads[:8]]
        for ad in ads:
            if not probe and ad['id'] not in state.data['seen']:
                async with state.lock:
                    if ad['id'] in state.data['seen']:
                        continue
                    if timestamp(ad['published']) >= boundary:
                        ad.update(found_at=utcnow().isoformat(), feed=sid)
                        state.data.setdefault('details', {})[ad['id']] = ad
                        if ad['id'] not in source.detail_queued:
                            source.detail_queued.add(ad['id'])
                            await pending.put(ad)
                    state.data['seen'][ad['id']] = ad['published']
                    state.dirty = True
        # Pagination reaches past the cutoff or today. Summary timestamps have a
        # source offset inconsistency, so retain a two-hour margin; detail decides.
        # Stop on overlap with the PREVIOUS successful scan of this specific
        # feed. Pages from a failed catch-up never advance the cursor.
        overlap = len(anchors.intersection(a['id'] for a in ads))
        if (not nxt or not ads or all(timestamp(a['published']) < boundary for a in ads)
                or (anchors and overlap >= min(3, len(anchors)))):
            break
        url = nxt
    else:
        raise ValueError('pagination_limit')
    if not probe and top:
        state.data.setdefault('heads', {})[sid] = {
            'ids': top, 'recheck': time.time() + 3600 if reconcile else key['recheck']}
        state.dirty = True
    return len(visited)


async def wait_or_stop(stop, seconds):
    if seconds <= 0:
        return
    try:
        await asyncio.wait_for(stop.wait(), seconds)
    except asyncio.TimeoutError:
        pass


async def poll_loop(source, search, state, pending, stop, period, probe, offset=0):
    previous, intervals, durations, errors = None, [], [], 0
    health = state.data['health'].setdefault(search['id'], {})
    await wait_or_stop(stop, offset)
    while not stop.is_set():
        delay = source.pacing.deadline(search['url']) - time.time()
        if delay > 0:
            await wait_or_stop(stop, delay)
            continue
        start = time.monotonic()
        try:
            pages = await poll_search(source, search, state, pending, probe)
            finished = time.monotonic()
            if previous is not None:
                intervals.append(finished - previous)
            previous = finished
            durations.append(finished - start)
            if len(durations) == 1 or health.get('error') or len(durations) % 24 == 0:
                LOG.info('Search %s ok pages=%s successful=%s errors=%s duration=%.2fs',
                         search['id'], pages, len(durations), errors, finished - start)
            health.update(last_success=utcnow().isoformat(), error=None, pages=pages,
                          cycles=health.get('cycles', 0) + 1,
                          interval_seconds=intervals[-1] if intervals else None)
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, RuntimeError) as e:
            if isinstance(e, SourceError) and e.deferred:
                continue
            errors += 1
            health.update(error=reason(e), last_failure=utcnow().isoformat())
            LOG.warning('Search %s %s delay=%ss', search['id'], reason(e),
                        math.ceil(max(period, source.pacing.deadline(search['url']) - time.time())))
        state.dirty = True
        await wait_or_stop(stop, max(0.1, period - (time.monotonic() - start)))
    LOG.info('Search %s summary ok=%s errors=%s max_success_gap=%.1fs',
             search['id'], len(durations), errors, max(intervals, default=0))
    return {'intervals': intervals, 'durations': durations, 'errors': errors}


async def detail_loop(source, state, pending, stop):
    while not stop.is_set():
        try:
            ad = await asyncio.wait_for(pending.get(), 1)
        except asyncio.TimeoutError:
            continue
        try:
            try:
                detail = parse_detail(await source.fetch(ad['url']), ad)
            except (aiohttp.ClientError, asyncio.TimeoutError, RuntimeError, ValueError) as exc:
                deferred = isinstance(exc, SourceError) and exc.deferred
                attempts = ad.get('tries', 0) + int(not deferred)
                gone = (isinstance(exc, SourceError) and exc.status in (403, 404, 410)
                        and not exc.until)
                until = max(getattr(exc, 'until', 0), source.pacing.deadline(ad['url']))
                if not deferred:
                    LOG.warning('Detail %s try=%s', reason(exc), attempts)
                async with state.lock:
                    if gone or (attempts >= 5 and not until):
                        state.data['details'].pop(ad['id'], None)
                    else:
                        delay = 0 if until else min(600, 15 * 2 ** min(attempts, 5))
                        ad.update(tries=attempts, retry_at=max(until, time.time() + delay))
                        state.data['details'][ad['id']] = ad
                    state.dirty = True
                continue
            async with state.lock:
                state.data.setdefault('details', {}).pop(ad['id'], None)
                state.dirty = True
                if detail and eligible(detail, state.data['cutoff']):
                    detail['detail_at'] = utcnow().isoformat()
                    state.data['outbox'].setdefault(ad['id'],
                        {'ad': detail, 'parts': message_parts(detail), 'next': 0, 'state': 'pending'})
                    # deliver() checkpoints the full outbox before the first POST.
        finally:
            source.detail_queued.discard(ad['id'])
            pending.task_done()


async def deliver(session, state):
    for item in list(state.data['outbox'].values()):
        if item['state'] in ('expired', 'sent'):
            continue
        if not eligible(item['ad'], state.data['cutoff']):
            item['state'] = 'expired'; state.dirty = True
            continue
        if item.get('retry_at', 0) > time.time():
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
                        LOG.warning('Telegram rate limited')
                        await state.save(); break
                    if r.status != 200 or not body.get('ok'):
                        LOG.warning('Telegram rejected request http_%s', r.status)
                        raise RuntimeError('telegram_rejected')
                item.setdefault('confirmed_at', {})[str(i)] = utcnow().isoformat()
                item.setdefault('telegram_date', {})[str(i)] = body.get('result', {}).get('date')
                item.setdefault('sent_at', {})[str(i)] = sent_at.isoformat()
                item.update(next=i + 1, state='sent' if i + 1 == len(item['parts']) else 'pending', retry_at=0)
                await state.save()
                await asyncio.sleep(1.1)
            except StorageError:
                raise
            except (aiohttp.ClientError, asyncio.TimeoutError, RuntimeError, ValueError) as exc:
                LOG.warning('Telegram send: %s', reason(exc))
                await state.save(); break


def prune(state):
    # Keep several days of IDs across Vienna midnight. Never remove today's
    # outbox, incomplete messages or candidates solely because a job restarted.
    before = utcnow() - dt.timedelta(days=3)
    for key in ('seen', 'details', 'outbox'):
        values = state.data.setdefault(key, {})
        for ad_id, value in list(values.items()):
            at = value if key == 'seen' else value.get('ad', value)['published']
            if timestamp(at) < before:
                del values[ad_id]
                state.dirty = True


async def queue_due(source, state, pending):
    now = time.time()
    for ad in list(state.data.get('details', {}).values()):
        if (ad['id'] not in source.detail_queued and ad.get('retry_at', 0) <= now
                and source.pacing.deadline(ad['url']) <= now):
            source.detail_queued.add(ad['id'])
            await pending.put(ad)


async def run(args):
    config = json.loads(Path('config.json').read_text())
    stop, pending = asyncio.Event(), asyncio.Queue()
    timeout = aiohttp.ClientTimeout(total=25)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        state = State(session, os.environ['GITHUB_REPOSITORY'], os.environ['GH_TOKEN'],
                      key_from_text(os.environ['STATE_KEY']))
        await state.restore(initial=args.initialize)
        LOG.info('State verified, mode=%s', args.mode)
        if args.mode == 'live':
            prune(state)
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
            await queue_due(source, state, pending)
        tasks = [asyncio.create_task(poll_loop(source, search, state, pending, stop,
                                              config['poll_seconds'], args.mode == 'probe',
                                              index * config['poll_seconds'] / len(config['searches'])))
                 for index, search in enumerate(config['searches'])]
        details = asyncio.create_task(detail_loop(source, state, pending, stop))
        deadline, saved = time.monotonic() + args.minutes * 60, time.monotonic()
        try:
            while time.monotonic() < deadline:
                if details.done():
                    await details
                    raise RuntimeError('detail_worker_stopped')
                for task in tasks:
                    if task.done():
                        await task
                        raise RuntimeError('search_worker_stopped')
                if args.mode == 'live':
                    await queue_due(source, state, pending)
                async with state.lock:
                    if args.mode == 'live':
                        await deliver(session, state)
                        if state.dirty and time.monotonic() - saved >= 120:
                            await state.save(); saved = time.monotonic()
                await asyncio.sleep(1)
        finally:
            stop.set()
            done = await asyncio.gather(*tasks, details, return_exceptions=True)
            if args.mode == 'live' and state.dirty:
                await state.save()
            for value in done:
                if isinstance(value, BaseException):
                    raise value
            results = done[:-1]
        if args.mode == 'probe':
            report = dict(zip([x['id'] for x in config['searches']], results))
            Path('probe.json').write_text(json.dumps(report))
            if any(r['errors'] or len(r['intervals']) < 3 or
                   not all(20 <= x <= 30 for x in r['intervals']) for r in results):
                raise RuntimeError('cadence_check_failed')
            LOG.info('Both searches passed source and cadence checks')
        elif any(not result['durations'] for result in results):
            raise RuntimeError('no_successful_search')
        elif any(result['errors'] for result in results):
            LOG.warning('Some searches failed, see per-feed summaries')
        LOG.info('Finished; encrypted state saved')


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['probe', 'live'], default='probe')
    parser.add_argument('--minutes', type=float, default=3)
    parser.add_argument('--initialize', action='store_true')
    try:
        asyncio.run(run(parser.parse_args()))
    except Exception as exc:
        # No request URLs or private payloads in public logs.
        frames = [f'{f.name}:{f.lineno}' for f in traceback.extract_tb(exc.__traceback__)
                  if Path(f.filename).name in ('monitor.py', 'vault.py', 'pacing.py')]
        LOG.error('Run stopped safely: %s at %s', reason(exc), ' '.join(frames))
        raise SystemExit(1)
