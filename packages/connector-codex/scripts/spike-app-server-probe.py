import json, subprocess, sys, time, threading
p = subprocess.Popen(['codex', 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
responses = {}; notes = []
def reader():
    for line in p.stdout:
        try: m = json.loads(line)
        except Exception: continue
        if 'id' in m and ('result' in m or 'error' in m): responses[m['id']] = m
        else: notes.append(m.get('method'))
threading.Thread(target=reader, daemon=True).start()
n = 0
def call(method, params=None, wait=10):
    global n; n += 1; i = n
    p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': i, 'method': method, 'params': params or {}}) + '\n'); p.stdin.flush()
    t = time.time()
    while i not in responses and time.time() - t < wait: time.sleep(0.05)
    return responses.get(i, {'timeout': True})
def short(x, k=400): return json.dumps(x, ensure_ascii=False)[:k]
r = call('initialize', {'clientInfo': {'name': 'dis-hive-spike', 'version': '0.0.1'}})
print('initialize', short(r, 300))
p.stdin.write(json.dumps({'jsonrpc': '2.0', 'method': 'initialized'}) + '\n'); p.stdin.flush()
acct = call('account/read', {})
res = acct.get('result', {}); a = res.get('account') or {}
print('account/read', {'type': a.get('type'), 'planType': a.get('planType'), 'keys': sorted(res.keys()), 'error': acct.get('error')})
print('account/rateLimits/read', short(call('account/rateLimits/read', {}), 600))
tl = call('thread/list', {'limit': 3})
items = (tl.get('result') or {}).get('data') or []
print('thread/list', len(items), 'fields:', sorted(items[0].keys()) if items else tl.get('error'))
print('thread/loaded/list', short(call('thread/loaded/list', {}), 300))
print('hooks/list', short(call('hooks/list', {}), 500))
print('notifications', sorted(set(filter(None, notes))))
p.terminate()
