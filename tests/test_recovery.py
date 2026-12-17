import asyncio
import base64
import datetime as dt
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import monitor as m
from pacing import Pacing, SourceError, retry_after


ROOT = 'https://www.willhaben.at/iad/kaufen-und-verkaufen/'
A, B, D = ROOT + 'a?keyword=one', ROOT + 'b', ROOT + 'd/something-9/'


def memory():
    return SimpleNamespace(data={'details': {}, 'seen': {}, 'outbox': {},
                                 'cutoff': (m.utcnow() - dt.timedelta(hours=1)).isoformat()},
                           dirty=False, lock=asyncio.Lock(), save=AsyncMock())


def response(status, data):
    r = AsyncMock()
    r.__aenter__.return_value = r
    r.status, r.headers = status, {}
    r.json.return_value = data
    return r


class Recovery(unittest.IsolatedAsyncioTestCase):
    def test_refusal_scope(self):
        state = memory()
        p = Pacing(state, clock=lambda: 1000)
        p.failed(D, 403, None)
        self.assertEqual(p.deadline(B), 0)
        p.failed(A, 403, None)
        with self.assertRaises(SourceError):
            p.check(A + '&page=2')
        p.check(B)
        self.assertEqual(p.deadline(A), 1060)

    def test_429_honors_server_and_survives_restart(self):
        st = memory()
        now = [1000]
        p = Pacing(st, lambda: now[0])
        p.failed(A, 429, '611')
        p.success(B)
        restored = Pacing(st, lambda: now[0])
        with self.assertRaises(SourceError) as err:
            restored.check(D)
        self.assertTrue(err.exception.deferred)
        self.assertEqual(restored.deadline(B), 1611)
        now[0] = 1611
        restored.check(B)
        restored.success(B)
        self.assertFalse(restored.rules)
        self.assertEqual(retry_after('Thu, 01 Jan 1970 00:17:30 GMT', 1000), 50)

    def test_adaptive_backoff(self):
        t = [500]
        p = Pacing(memory(), lambda: t[0])
        for expected in [30, 60, 120, 240, 480, 900]:
            exc = p.failed(A, 429, None)
            self.assertEqual(exc.until - t[0], expected)
            t[0] = exc.until

    async def test_no_http_when_limited(self):
        s = m.Source(Mock(), memory())
        s.pacing.failed(A, 429, '90')
        with self.assertRaises(SourceError):
            await s.fetch(B)
        s.session.get.assert_not_called()

    async def test_gone_detail_leaves_queue(self):
        st, q, stop = memory(), asyncio.Queue(), asyncio.Event()
        source = m.Source(Mock(), st)
        ad = {'id': '9', 'url': D}
        st.data['details']['9'] = ad
        await m.queue_due(source, st, q)
        async def gone(url):
            stop.set()
            raise SourceError(404)
        source.fetch = gone
        await m.detail_loop(source, st, q, stop)
        self.assertFalse(st.data['details'])
        self.assertFalse(source.detail_queued)

    async def test_anchor_only_advances_on_full_success(self):
        st, q = memory(), asyncio.Queue()
        s = m.Source(Mock(), st)
        s.fetch = AsyncMock(return_value='html')
        def row(i):
            return dict(id=str(i), url=D, published=m.utcnow().isoformat())
        search = {'url': A, 'id': 'apple'}
        with patch.object(m, 'parse_search', side_effect=[
                ([row(1)], A+'&page=2'), ([row(2)], None),
                ([row(3), row(1)], A+'&page=2'),
                ([row(4)], A+'&page=2'), ValueError('bad'),
                ([row(4)], A+'&page=2'), ([row(5)], None)]):
            self.assertEqual(await m.poll_search(s, search, st, q), 2)
            self.assertEqual(await m.poll_search(s, search, st, q), 1)
            with self.assertRaises(ValueError):
                await m.poll_search(s, search, st, q)
            self.assertEqual(await m.poll_search(s, search, st, q), 2)
        self.assertEqual(q.qsize(), 5)

    async def test_ack_lost_or_conflicting_writer(self):
        for ours in (True, False):
            session = Mock()
            st = m.State(session, 'owner/repo', 'test', b'a'*32)
            st.data = {'n': 1}
            st.sha = 'base'
            session.put.return_value = response(409, {})
            async def read(**kwargs):
                same = session.put.call_args.kwargs['json']['content']
                return {'sha': 'new', 'content': same if ours else base64.b64encode(b'other')}
            st.read = read
            with patch.object(m.asyncio, 'sleep', new=AsyncMock()):
                if ours:
                    await st.save()
                    self.assertEqual(st.sha, 'new')
                else:
                    with self.assertRaises(m.StorageError):
                        await st.save()
            session.put.assert_called_once()

    def test_no_exception_text_in_log(self):
        self.assertEqual(m.reason(ValueError('secret_url_or_body')), 'ValueError')
