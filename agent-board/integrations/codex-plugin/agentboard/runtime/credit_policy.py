"""Read-only eligibility probe, not a provider-enforced spending cap."""
import math
import time
from decimal import Decimal, InvalidOperation


class CreditPolicyError(RuntimeError):
    pass


def _refuse(reason):
    raise CreditPolicyError('Codex included-usage check refused work: ' + reason) from None


def _account(value):
    account = value.get('account') if isinstance(value, dict) else None
    if (not isinstance(account, dict) or account.get('type') != 'chatgpt'
            or not isinstance(account.get('email'), str) or not account['email'].strip()
            or account.get('planType') in (None, '', 'unknown')):
        _refuse('a known ChatGPT account is required.')
    return account


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def require_included_usage(request, now=None):
    """Return no account data; RPC errors and refusals contain no provider payloads.

    Inspect every returned bucket rather than guessing which quota a model alias uses.
    This deliberately refuses ambiguous accounts instead of silently billing credits.
    """
    now = time.time() if now is None else now
    try:
        before = _account(request('account/read', {'refreshToken': False}))
        result = request('account/rateLimits/read', {})
        after = _account(request('account/read', {'refreshToken': False}))
    except CreditPolicyError:
        raise
    except Exception:
        _refuse('account eligibility could not be read; retry after checking the account.')
    if before != after:
        _refuse('the account changed during the check.')
    if not isinstance(result, dict) or result.get('ordinaryUsageAllowed') is not True:
        _refuse('the provider has not explicitly allowed ordinary included usage.')
    buckets = [result.get('rateLimits')]
    mapping = result.get('rateLimitsByLimitId')
    if mapping is not None:
        if not isinstance(mapping, dict):
            _refuse('quota buckets are invalid.')
        buckets.extend(mapping.values())
    for bucket in buckets:
        if not isinstance(bucket, dict):
            _refuse('quota information is unavailable.')
        credits = bucket.get('credits')
        if (not isinstance(credits, dict) or credits.get('hasCredits') is not False
                or credits.get('unlimited') is not False):
            _refuse('credits are available or their state is unknown.')
        balance = credits.get('balance')
        if balance is not None:
            try:
                amount = Decimal(str(balance))
                zero = amount.is_finite() and amount == 0
            except (InvalidOperation, ValueError):
                zero = False
            if not zero:
                _refuse('the reported credit balance is not explicitly zero.')
        if bucket.get('rateLimitReachedType') is not None or bucket.get('spendControlReached') is True:
            _refuse('the provider reports a usage limit.')
        windows = [bucket[key] for key in ('primary', 'secondary') if bucket.get(key) is not None]
        if not windows:
            _refuse('included quota windows are unavailable.')
        for window in windows:
            if not isinstance(window, dict):
                _refuse('included quota windows are invalid.')
            used, duration, reset = (window.get(key) for key in
                                     ('usedPercent', 'windowDurationMins', 'resetsAt'))
            if (not _number(used) or not 0 <= used < 100 or not _number(duration)
                    or duration <= 0 or not _number(reset) or reset <= now):
                _refuse('included quota is exhausted, stale or unknown.')


class IncludedUsageGate:
    """Probe before allocating an attempt; cache denials only, never permission."""
    def __init__(self, runner_factory, config, store, clock=time.time):
        self.factory, self.config, self.store, self.clock = runner_factory, config, store, clock

    def __call__(self):
        import json
        now = self.clock()
        saved = self.store.get('codex-included-usage')
        if saved:
            try:
                previous = json.loads(saved)
                if previous.get('shutdownUncertain') is True:
                    return False
                retry = previous.get('retryAt')
                if previous.get('allowed') is False and _number(retry) and now < retry <= now + 60:
                    return False
            except (ValueError, AttributeError):
                pass
        runner = None
        shutdown_uncertain = False
        allowed, reason = False, 'Account eligibility could not be read.'
        try:
            # Initialization and account RPCs do not start a thread or a model turn.
            runner = self.factory(self.config)
            require_included_usage(runner.request, now=now)
            allowed, reason = True, None
        except CreditPolicyError as error:
            reason = str(error)
        except Exception:
            pass
        finally:
            if runner is not None:
                try:
                    closed = runner.close()
                    # No thread or tool was started: direct App Server exit is sufficient
                    # for this read-only probe even without a Windows process job.
                    exited = type(runner.process.poll()) is int
                    shutdown_uncertain = closed is not True and not exited
                except Exception:
                    shutdown_uncertain = True
                if shutdown_uncertain:
                    allowed, reason = False, 'Account probe shutdown is uncertain; inspect the host before retrying.'
        finished = self.clock()
        with self.store.db:
            self.store.set('codex-included-usage', json.dumps(dict(
                allowed=allowed, reason=reason, checkedAt=finished, shutdownUncertain=shutdown_uncertain,
                retryAt=finished + 60 if not allowed and not shutdown_uncertain else None)))
        return allowed
