#!/usr/bin/env python3
"""Real shim HTTP/SSE against fake Codex: late compact, watchdog, failed interrupt.
No model calls, credentials, live service changes or real conversation data.
"""
import json, os, shutil, signal, socket, subprocess, sys, tempfile, threading, time
from pathlib import Path
import urllib.request
from concurrent.futures import ThreadPoolExecutor


def fake():
    mutex = threading.Lock()
    active, modes = {}, {}
    counter = 0
    tool_pending = {}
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
    def normal_finish(tid, text='OK'):
        event('item/agentMessage/delta', tid, delta=text)
        event('turn/completed', tid, turn={'id': 'normal-' + tid, 'status': 'completed'})
    def delayed_summary(tid):
        time.sleep(.25)
        normal_finish(tid, '<compaction_result><summary>Test summary.</summary></compaction_result>')
    def tool_during_fork(tid):
        time.sleep(.06)
        rid = 'tool-' + tid; tool_pending[rid] = tid
        send({'id': rid, 'method': 'item/tool/call', 'params': {'threadId': tid,
              'tool': 'bash', 'callId': rid, 'arguments': {'command': 'not executed'}}})
    def running_during_fork(tid):
        time.sleep(.9); normal_finish(tid)
    for line in sys.stdin:
        m = json.loads(line)
        with open(os.environ['FAKE_CAPTURE'], 'a') as f:
            f.write(json.dumps(m) + '\n')
        mid, method, p = m.get('id'), m.get('method'), m.get('params', {})
        result = {}
        if method is None and mid in tool_pending:
            normal_finish(tool_pending.pop(mid)); continue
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
                modes[tid] = next((mode for mode in ['reject', 'watchdog', 'early-terminal', 'park-during-fork', 'run-during-fork'] if mode in prompt), 'late')
            send({'id': mid, 'result': {'turn': {'id': 'normal-' + tid}}})
            if 'HOLD_ACTIVE' in prompt and not tid.endswith('-fork'):
                event('turn/started', tid, turn={'id': 'normal-' + tid, 'status': 'inProgress'})
                # The tool must appear AFTER the fork begins: initially only running=true.
                continue
            if tid.endswith('-fork') and modes.get(tid[:-5]) in ['park-during-fork', 'run-during-fork']:
                parent = tid[:-5]
                target = tool_during_fork if modes[parent] == 'park-during-fork' else running_during_fork
                threading.Thread(target=target, args=(parent,), daemon=True).start()
                threading.Thread(target=delayed_summary, args=(tid,), daemon=True).start()
                continue
            text = '<compaction_result><summary>Test summary.</summary></compaction_result>' if tid.endswith('-fork') else 'OK'
            event('item/agentMessage/delta', tid, delta=text)
            event('turn/completed', tid, turn={'id': 'normal-' + tid, 'status': 'completed'})
            continue
        elif method == 'thread/compact/start':
            tid = p['threadId']; active[tid] = True
            send({'id': mid, 'result': {}})
            if modes[tid] == 'early-terminal':
                # Actual regression ordering: old terminal arrives before compact start.
                event('turn/completed', tid, turn={'id': 'normal-' + tid, 'status': 'interrupted'})
                event('turn/started', tid, turn={'id': 'normal-' + tid, 'status': 'inProgress'})
            event('turn/started', tid, turn={'id': 'compact-' + tid, 'status': 'inProgress'})
            if modes[tid] == 'early-terminal':
                event('turn/completed', tid, turn={'id': 'normal-' + tid, 'status': 'completed'})
                event('turn/completed', tid, turn={'status': 'completed'})
            event('item/completed', tid, item={'type': 'contextCompaction'})
            if modes[tid] in ['late', 'early-terminal']:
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
        def post(key, messages, compact=False, tools=False):
            headers = {'Content-Type': 'application/json'}
            if compact: headers['x-shim-operation'] = 'compact'
            data = {'model': 'mock-model', 'prompt_cache_key': key, 'messages': messages}
            if tools:
                data['tools'] = [{'type': 'function', 'function': {'name': 'bash', 'parameters': {'type': 'object'}}}]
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
            selected = set(os.environ.get('COMPACT_TEST_CASES', 'late,watchdog,reject,early-terminal,park-during-fork,run-during-fork').split(','))
            for mode in [m for m in ['late', 'watchdog', 'reject', 'early-terminal'] if m in selected]:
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
                assert state.get('compactions', 0) == (1 if mode in ['late', 'early-terminal'] else 0)
                final = [x for x in rpc() if x.get('method') == 'turn/start' and x['params']['threadId'] == tid][-1]
                assert 'after-' + mode in final['params']['input'][0]['text']
                print('PASS', mode, 'completion unlocks; timed-out input retained and sent once')
            for mode in [m for m in ['park-during-fork', 'run-during-fork'] if m in selected]:
                key = 'compact-test-' + mode
                history = [{'role': 'user', 'content': mode}]
                assert 'OK' in post(key, history, tools=True)
                statefile = root / 'sessions' / (__import__('hashlib').sha1(key.encode()).hexdigest() + '.json')
                tid = json.loads(statefile.read_text())['threadId']
                history += [{'role': 'user', 'content': 'HOLD_ACTIVE'}]
                with ThreadPoolExecutor(1) as pool:
                    running = pool.submit(post, key, history, False, True)
                    until(lambda: count(tid) == 2)
                    compact = history + [{'role': 'user', 'content': '<compaction_instructions>Summarize.</compaction_instructions>'}]
                    assert '<compaction_result>' in post(key, compact, True)
                    assert not any(x.get('method') == 'thread/compact/start' and x['params']['threadId'] == tid for x in rpc())
                    assert all(x['threadId'] != tid for x in get()['compactingThreads'])
                    wire = running.result(timeout=3)
                if mode == 'park-during-fork':
                    tc = [t for line in wire.splitlines() if line.startswith('data: {')
                          for choice in json.loads(line[6:]).get('choices', [])
                          for t in choice.get('delta', {}).get('tool_calls', [])]
                    assert len(tc) == 1, wire
                    state = json.loads(statefile.read_text())
                    assert tc[0]['id'] in state['parked'], 'summary overwrote newly parked tool state'
                    history += [{'role': 'assistant', 'content': None, 'tool_calls': tc},
                                {'role': 'tool', 'tool_call_id': tc[0]['id'], 'content': 'REAL_RESULT'}]
                    assert 'OK' in post(key, history, tools=True)
                    assert count(tid) == 2, 'parked result must resume existing turn'
                else:
                    assert 'OK' in wire
                assert 'OK' in post(key, history + [{'role': 'user', 'content': 'after busy fork'}], tools=True)
                print('PASS', mode, 'skips native compaction; original turn/tools preserved')
            print(f'{len(selected)} HTTP/SSE compaction scenarios passed; no real model calls.')
        except Exception:
            log.flush(); log.seek(0); print(log.read(), file=sys.stderr); raise
        finally:
            os.killpg(proc.pid, signal.SIGTERM); proc.wait(timeout=5); log.close()

if __name__ == '__main__':
    fake() if os.environ.get('FAKE_CAPTURE') else run()
