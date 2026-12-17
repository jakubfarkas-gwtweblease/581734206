"""Polite retry scheduling. Never shorten a server's Retry-After."""
import datetime as dt
import math
import time
from email.utils import parsedate_to_datetime
from urllib.parse import urlparse


def retry_after(value, now):
    if not value:
        return 0
    try:
        seconds = int(value)
        if seconds < 0:
            return 0
        return seconds
    except (TypeError, ValueError):
        try:
            when = parsedate_to_datetime(value)
            if when.tzinfo is None:
                when = when.replace(tzinfo=dt.timezone.utc)
            return max(0, math.ceil(when.timestamp() - now))
        except (ValueError, TypeError, OverflowError):
            return 0


class SourceError(RuntimeError):
    def __init__(self, status, until=0, deferred=False):
        self.status, self.until, self.deferred = status, until, deferred
        super().__init__('deferred' if deferred else 'http_%d' % status)


class Pacing:
    def __init__(self, state, clock=time.time):
        self.state, self.clock = state, clock
        self.rules = state.data.setdefault('retry_rules', {})
        # A previous version may still have an unexpired site-wide wait.
        old = state.data.pop('cooldown_until', 0)
        if old > clock():
            self.rules['site'] = {'until': old, 'status': 429, 'count': 1}

    @staticmethod
    def scope(url):
        # All pagination of the same search uses a single budget.
        return urlparse(url).path

    def deadline(self, url):
        return max(self.rules.get(key, {}).get('until', 0)
                   for key in ('site', self.scope(url)))

    def check(self, url):
        now = self.clock()
        for key in ('site', self.scope(url)):
            rule = self.rules.get(key)
            if rule and rule['until'] > now:
                raise SourceError(rule['status'], self.deadline(url), deferred=True)

    def failed(self, url, status, header):
        now = self.clock()
        delay = retry_after(header, now)
        detail = '/d/' in self.scope(url)
        if status in (404, 410) or (detail and status == 403 and not delay):
            return SourceError(status)
        if status not in (403, 429, 503) and not delay:
            return SourceError(status)
        # 429 and server-directed waits apply across the host. A refusal on
        # one resource without a Retry-After is isolated to that resource.
        key = 'site' if status == 429 or delay else self.scope(url)
        rule = self.rules.get(key, {})
        count = rule.get('count', 0) + int(rule.get('until', 0) <= now)
        default = 60 if status == 403 else 30
        delay = delay or min(900, default * 2 ** min(5, max(0, count - 1)))
        until = max(rule.get('until', 0), now + delay)
        self.rules[key] = {'status': status, 'until': until, 'count': count}
        self.state.dirty = True
        return SourceError(status, until)

    def success(self, url):
        now = self.clock()
        for key in ('site', self.scope(url)):
            if key in self.rules and self.rules[key]['until'] <= now:
                del self.rules[key]
                self.state.dirty = True
