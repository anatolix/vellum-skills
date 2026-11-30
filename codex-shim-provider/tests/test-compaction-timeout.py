#!/usr/bin/env python3
"""Real shim HTTP/SSE against fake Codex: late compact, watchdog, failed interrupt.
No model calls, credentials, live service changes or real conversation data.
"""
import json, os, shutil, signal, socket, subprocess, sys, tempfile, threading, time
from pathlib import Path
import urllib.request


def fake():
    mutex = threading.Lock()
    active, modes = {}, {}
    counter = 0
    def send(obj):
        with mutex:
            print(json.dumps(obj), flush=True)
    def event(method, tid, **kw):
        send({'method': method, 'params': {'threadId': tid, **kw}})
    def finish(tid, status='completed'):
        active[tid] = False
        event('turn/completed', tid, turn={'id': 'compact-' + tid, 'status': status})
    def later(tid, delay, status):
        time.sleep(delay); finish(tid, status)
    for line in sys.stdin:
        m = json.loads(line)
        with open(os.environ['FAKE_CAPTURE'], 'a') as f:
            f.write(json.dumps(m) + '\n')
        mid, method, p = m.get('id'), m.get('method'), m.get('params', {})
        result = {}
        if method == 'model/list':
            result = {'data': [{'id': 'mock-model'}]}
        elif method == 'thread/start':
            counter += 1; result = {'thread': {'id': f't{counter}'}}
        elif method == 'thread/fork':
            tid = p['threadId'] + '-fork'; result = {'thread': {'id': tid}}
        elif method == 'turn/start':
            tid = p['threadId']
            if active.get(tid):
                send({'id': mid, 'error': {'message': 'ActiveTurnNotSteerable { turn_kind: Compact }'}})
                continue
            prompt = p['input'][0]['text']
            if tid not in modes:
                modes[tid] = 'reject' if 'reject' in prompt else 'watchdog' if 'watchdog' in prompt else 'late'
            send({'id': mid, 'result': {'turn': {'id': 'normal-' + tid}}})
            text = '<compaction_result><summary>Test summary.</summary></compaction_result>' if tid.endswith('-fork') else 'OK'
            event('item/agentMessage/delta', tid, delta=text)
            event('turn/completed', tid, turn={'id': 'normal-' + tid, 'status': 'completed'})
            continue
        elif method == 'thread/compact/start':
            tid = p['threadId']; active[tid] = True
            send({'id': mid, 'result': {}})
            event('turn/started', tid, turn={'id': 'compact-' + tid, 'status': 'inProgress'})
            event('item/completed', tid, item={'type': 'contextCompaction'})
            if modes[tid] == 'late':
                threading.Thread(target=later, args=(tid, .8, 'completed'), daemon=True).start()
            continue
        elif method == 'turn/interrupt':
            tid = p['threadId']
            if modes[tid] == 'reject':
                send({'id': mid, 'error': {'message': 'interrupt refused'}}); continue
            if modes[tid] == 'watchdog':
                threading.Thread(target=later, args=(tid, .4, 'interrupted'), daemon=True).start()
        send({'id': mid, 'result': result})


def run():
    here = Path(__file__).resolve()
    shim = os.environ.get('SHIM_UNDER_TEST', str(here.parent.parent / 'scripts/server-v2.js'))
    with tempfile.TemporaryDirectory(prefix='compact-timeout-') as tmp:
        root = Path(tmp); fakebin = root / 'fake-codex'
        shutil.copyfile(here, fakebin); fakebin.chmod(0o755)
        home = root / 'codex'; home.mkdir()
        (home / 'models_cache.json').write_text(json.dumps({'models': [{'slug': 'mock-model'}]}))
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        env = {**os.environ, 'CODEX_BIN': str(fakebin), 'SHIM_CODEX_HOME': str(home),
               'SHIM_PORT': str(port), 'SHIM_WORKDIR': tmp, 'CODEX_WORKDIR': tmp + '/work',
               'SHIM_SESSIONS_DIR': tmp + '/sessions', 'SHIM_SAFE_MODEL_CATALOG': tmp + '/safe.json',
               'SHIM_HISTEDIT_DIR': tmp + '/history', 'SHIM_FP_DIR': tmp + '/fp',
               'SHIM_MODELS': 'mock-model', 'SHIM_COMPACT_WAIT_MS': '100',
               'SHIM_COMPACT_SOFT_MS': '40', 'SHIM_COMPACT_INTERRUPT_MS': '350',
               'FAKE_CAPTURE': tmp + '/capture.jsonl'}
        env.pop('SHIM_UI_SOCKET', None)
        # Dump paths are relative to cwd; keep them isolated from repo/runtime.
        log = open(root / 'log', 'w+')
        proc = subprocess.Popen([shutil.which('bun'), shim], env=env, cwd=tmp,
                                stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        base = f'http://127.0.0.1:{port}'
        def get():
            return json.loads(urllib.request.urlopen(base + '/chats', timeout=3).read())
        def post(key, messages, compact=False):
            headers = {'Content-Type': 'application/json'}
            if compact: headers['x-shim-operation'] = 'compact'
            data = {'model': 'mock-model', 'prompt_cache_key': key, 'messages': messages}
            with urllib.request.urlopen(urllib.request.Request(base + '/v1/chat/completions',
                    json.dumps(data).encode(), headers), timeout=5) as response:
                return response.read().decode()
        def rpc():
            return [json.loads(x) for x in (root / 'capture.jsonl').read_text().splitlines()]
        def count(tid):
            return sum(x.get('method') == 'turn/start' and x.get('params', {}).get('threadId') == tid for x in rpc())
        def until(predicate, timeout=3):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if predicate(): return
                time.sleep(.02)
            raise AssertionError('timeout waiting for condition')
        try:
            for _ in range(100):
                try: get(); break
                except Exception: time.sleep(.03)
            else: raise AssertionError('shim did not start')
            for mode in ['late', 'watchdog', 'reject']:
                key = 'compact-test-' + mode
                messages = [{'role': 'user', 'content': mode}]
                assert 'OK' in post(key, messages)
                tid = next(c['threadId'] for c in get()['chats'] if c['file'] == __import__('hashlib').sha1(key.encode()).hexdigest() + '.json')
                compact = messages + [{'role': 'user', 'content': '<compaction_instructions>Summarize.</compaction_instructions>'}]
                assert '<compaction_result>' in post(key, compact, True)
                assert any(x['threadId'] == tid for x in get()['compactingThreads'])
                after = messages + [{'role': 'user', 'content': 'after-' + mode}]
                assert 'compaction_in_progress' in post(key, after)
                assert count(tid) == 1, 'timed-out request was submitted to busy Codex'
                assert any(x['threadId'] == tid for x in get()['compactingThreads'])
                # Another chat remains usable while this one is locked.
                assert 'OK' in post(key + '-other', [{'role': 'user', 'content': 'other'}])
                if mode == 'reject':
                    until(lambda: any(x.get('method') == 'turn/interrupt' and x['params']['threadId'] == tid for x in rpc()))
                    assert 'compaction_in_progress' in post(key, after)
                    assert count(tid) == 1
                    print('PASS rejected interrupt retains lock; other chats unaffected')
                    continue
                if mode == 'watchdog':
                    until(lambda: any(x.get('method') == 'turn/interrupt' and x['params']['threadId'] == tid for x in rpc()))
                    assert 'compaction_in_progress' in post(key, after), 'interrupt ACK unlocked early'
                    assert count(tid) == 1
                until(lambda: all(x['threadId'] != tid for x in get()['compactingThreads']))
                assert 'OK' in post(key, after), 'same input must be retryable after terminal event'
                assert count(tid) == 2
                state = json.loads(next((root / 'sessions').glob(__import__('hashlib').sha1(key.encode()).hexdigest() + '.json')).read_text())
                assert state.get('compactions', 0) == (1 if mode == 'late' else 0)
                final = [x for x in rpc() if x.get('method') == 'turn/start' and x['params']['threadId'] == tid][-1]
                assert 'after-' + mode in final['params']['input'][0]['text']
                print('PASS', mode, 'completion unlocks; timed-out input retained and sent once')
            print('3 HTTP/SSE compaction scenarios passed; no real model calls.')
        except Exception:
            log.flush(); log.seek(0); print(log.read(), file=sys.stderr); raise
        finally:
            os.killpg(proc.pid, signal.SIGTERM); proc.wait(timeout=5); log.close()

if __name__ == '__main__':
    fake() if os.environ.get('FAKE_CAPTURE') else run()
