"""E2E: a newer version uploaded with the normal Upload button must not leave the old one answering.
Run like e2e/run.py (API with DEV_LOGIN=1 and FAKE_LLM=1, plus the web app), then: python3 e2e/versions.py"""
import json, os, shutil, tempfile, time
from playwright.sync_api import sync_playwright
S = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'samples') + '/'
BASE = os.environ.get('BASE_URL', 'http://localhost:3000')
RENAMED = os.path.join(tempfile.mkdtemp(), 'expenses-2026.pdf')  # v2 under an unrelated name: caught by content
shutil.copy(S + 'travel-policy-v2.pdf', RENAMED)
results = []
def check(name, cond, detail=''):
    results.append(bool(cond)); print(('PASS ' if cond else 'FAIL ') + name, detail)
def rows(page): return page.eval_on_selector_all('aside li', "els=>els.map(e=>e.innerText.replace(/\\n/g,' | ').slice(0,200))")
def docs(page):
    chats = page.request.get(BASE + '/api/conversations').json()['conversations']
    if not chats: return []
    return [(d['title'], d['version'], d['status'], d['likelyVersionOf'])
            for d in page.request.get(BASE + '/api/documents?conversationId=' + chats[0]['id']).json()['documents']]
def wait_ready(page, n):
    for _ in range(60):
        d=docs(page)
        if len(d)>=n and all(x[2]!='processing' for x in d): return d
        time.sleep(.5)
    return docs(page)
def ask(page,q):
    chat = page.request.get(BASE + '/api/conversations').json()['conversations'][0]['id']
    r=page.request.post(BASE+'/api/chat',data=json.dumps({'question':q,'conversationId':chat}),headers={'Content-Type':'application/json'}).json()['message']
    return r['status'], [(c['title'],c['version']) for c in r['citations'] if c['kind']=='quote'], r['content'][:90]
with sync_playwright() as p:
    b=p.chromium.launch()
    for scenario in ['replace','keep','content']:
        ctx=b.new_context(viewport={'width':1360,'height':900}); page=ctx.new_page(); page.goto(BASE+'/login')
        page.request.post(BASE+'/api/auth/dev-login',data=json.dumps({'email':f'{scenario}{int(time.time())}@example.com'}),headers={'Content-Type':'application/json'})
        page.goto(BASE+'/'); page.wait_for_selector('text=Start by uploading a document')
        inp='input[type=file][multiple]'
        page.set_input_files(inp,[S+'travel-policy-v1.pdf', S+'acme-freight-msa.docx']); wait_ready(page,2); page.reload(); time.sleep(1.5)
        a = ask(page, 'What is the hotel limit per night?')
        check(f'{scenario}: v1 answers before the new upload', 'EUR 150' in a[2], str(a))
        if scenario in ('replace','keep'):
            page.set_input_files(inp,[S+'travel-policy-v2.pdf']); time.sleep(1)
            check(f'{scenario}: same-name upload asks replace or keep both', page.locator('text=looks like a newer version of').count() > 0)
            page.click('button:has-text("Replace travel policy v1")' if scenario=='replace' else 'button:has-text("Keep both")')
            time.sleep(1); d = wait_ready(page, 2)
            if scenario == 'replace':
                check('replace: one document, now v2, version dropped from the title', len([x for x in d if 'travel' in x[0]]) == 1 and ('travel policy', 2, 'ready', None) in d, str(d))
            else:
                check('keep both: two separate documents', len([x for x in d if 'travel' in x[0]]) == 2, str(d))
        else:
            page.set_input_files(inp, [RENAMED])
            d = wait_ready(page, 3); page.reload(); time.sleep(1.5)
            check('content: renamed new version is flagged', any(x[0] == 'expenses 2026' and x[3] for x in d), str(d))
            check('content: banner offers to replace', page.locator('text=Both are searched until you choose').count() > 0)
            page.click('button:has-text("Replace travel policy v1")'); time.sleep(2)
            d = docs(page)
            check('content: merged into one document at v2', ('travel policy', 2, 'ready', None) in d and len(d) == 2, str(d))
        a = ask(page, 'What is the hotel limit per night?')
        if scenario != 'keep':
            check(f'{scenario}: answers come only from v2', 'EUR 180' in a[2] and all(v == 2 for _, v in a[1]), str(a))
        ctx.close()
    b.close()
print(f'\n{sum(results)}/{len(results)} passed')
raise SystemExit(0 if all(results) else 1)
