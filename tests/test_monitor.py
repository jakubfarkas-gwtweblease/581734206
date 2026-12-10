import datetime as dt
import unittest
from monitor import eligible, parse_detail, parse_search, message_parts, free, HEADER
from vault import seal, unseal


def html(props):
    import json
    return '<script id="__NEXT_DATA__" type="application/json">' + json.dumps({'props': {'pageProps': props}}) + '</script>'


def detail(date='2026-12-10T12:00:00+01:00', price='0'):
    return html({'advertDetails': {'id': '123', 'description': 'iPhone',
        'firstPublishedDate': date, 'publishedDate': '2026-12-10T12:00:00+01:00',
        'attributes': {'attribute': [{'name': k, 'values': [v]} for k,v in {
            'DESCRIPTION': '<p>Celý popis</p><p>Druhý odsek</p>',
            'PRICE/AMOUNT': price, 'PRICE_FOR_DISPLAY': 'zu verschenken'}.items()]}}})


class MonitorTests(unittest.TestCase):
    def test_only_new_today_vienna_and_not_future(self):
        cutoff='2026-12-10T10:00:00Z'; at=dt.datetime.fromisoformat('2026-12-10T11:00:00+00:00')
        for published, expected in [('2026-12-10T10:30:00Z', True),
                                    ('2026-12-10T09:30:00Z', False),
                                    ('2026-12-09T23:30:00+01:00', False),
                                    ('2026-12-10T12:30:00Z', False)]:
            self.assertEqual(eligible({'published':published},cutoff,at),expected)

    def test_previous_day_pending_expires(self):
        self.assertFalse(eligible({'published':'2026-12-10T23:59:00+01:00'},
                                 '2026-12-10T00:00:00Z',
                                 dt.datetime.fromisoformat('2026-12-11T00:01:00+01:00')))

    def test_renewed_old_ad_uses_first_publication(self):
        ad=parse_detail(detail('2026-12-09T12:00:00+01:00'),{'id':'123','url':'x'})
        self.assertTrue(ad['published'].startswith('2026-12-09'))

    def test_full_description_and_paid_rejection(self):
        self.assertEqual(parse_detail(detail(),{'id':'123'})['description'],'Celý popis\nDruhý odsek')
        self.assertIsNone(parse_detail(detail(price='1'),{'id':'123'}))
        self.assertFalse(free({'PRICE_FOR_DISPLAY':'zu verschenken'}))

    def test_exact_message_and_long_unicode(self):
        ad={'title':'iPhone','description':'Popis','price':'0 € · zu verschenken','url':'https://example.test','published':'2026-12-10T06:04:12Z'}
        self.assertEqual(message_parts(ad),[HEADER+'\n\niPhone\n\nPopis\n\n0 € · zu verschenken\n\nČas pridania inzerátu: 10.12.2026 07:04:12\n\nhttps://example.test'])
        ad['description']='🚲'*5000
        parts=message_parts(ad)
        self.assertTrue(all(len(p.encode('utf-16-le'))//2<=4096 for p in parts))
        self.assertIn('🚲'*5000,''.join(parts))

    def test_unexpected_or_truncated_source_fails_closed(self):
        with self.assertRaises(ValueError):parse_search('<html>captcha</html>','https://www.willhaben.at/iad/kaufen-und-verkaufen/x')
        with self.assertRaises(ValueError):parse_search(html({'searchResult':{'rowsFound':1,'rowsReturned':1,'advertSummaryList':{'advertSummary':[]}}}),'x')

    def test_encrypted_state_roundtrip_and_tamper(self):
        key=b'x'*32; data={'cutoff':'date','outbox':{'123':{'state':'sent'}}}
        raw=seal(data,key)
        self.assertNotIn(b'outbox',raw)
        self.assertEqual(unseal(raw,key),data)
        with self.assertRaises(ValueError):unseal(raw,b'y'*32)


if __name__=='__main__':unittest.main()

class OutboxSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_checkpoint_failure_prevents_telegram(self):
        import monitor
        class State:
            data={'cutoff':'2026-01-01T00:00:00Z','outbox':{}}
            async def save(self):raise RuntimeError('state_write_failed')
        class Session:
            def post(self,*a,**kw):raise AssertionError('must not send without checkpoint')
        ad={'published':monitor.utcnow().isoformat(),'title':'x','description':'x','price':'0','url':'x'}
        State.data['outbox']['123']={'ad':ad,'parts':['x'],'state':'pending','next':0}
        with self.assertRaises(RuntimeError):await monitor.deliver(Session(),State())

    async def test_probe_does_not_consume_new_ad(self):
        import monitor
        from unittest.mock import patch
        class State:
            data={'cutoff':monitor.utcnow().isoformat(),'seen':{}}
            lock=__import__('asyncio').Lock()
        class Source:
            async def fetch(self,url):return 'html'
        ad={'id':'123','published':monitor.utcnow().isoformat(),'url':'x'}
        with patch.object(monitor,'parse_search',return_value=([ad],None)):
            await monitor.poll_search(Source(),{'url':'x'},State(),__import__('asyncio').Queue(),probe=True)
        self.assertEqual(State.data['seen'],{})
