import os
"""End-to-end test: two users, uploads, versioning, deletion, isolation.
Run the API (with DEV_LOGIN=1) and web app first, then: pip install playwright && playwright install chromium && python3 e2e/run.py
With FAKE_LLM=1 the answers are keyword-based; with a real OpenAI key some checks depend on model wording."""
import json, re, sys, time
from playwright.sync_api import sync_playwright, expect

S = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'samples') + '/'
BASE = os.environ.get('BASE_URL', 'http://localhost:3000')
shots = os.environ.get('SHOTS_DIR', '/tmp/')
results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond), detail)); print(('PASS ' if cond else 'FAIL ') + name, detail)

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 1360, 'height': 860})
    page = ctx.new_page()
    page.goto(BASE + '/')
    page.wait_for_url('**/login')
    email = f'alice{int(time.time())}@example.com'
    check('login page offers Google sign-in only', page.locator('a:has-text("Continue with Google")').count() == 1
          and page.locator('input[type=password]').count() == 0)
    r = page.request.post(BASE + '/api/auth/signup', data=json.dumps({'email': email, 'password': 'x' * 12}), headers={'Content-Type': 'application/json'})
    check('password sign-up endpoint is gone', r.status in (401, 404), str(r.status))
    # Real Google can't run here; the dev-only login (DEV_LOGIN=1, refused in production) stands in.
    r = page.request.post(BASE + '/api/auth/dev-login', data=json.dumps({'email': email}), headers={'Content-Type': 'application/json'})
    assert r.ok, r.text()
    page.goto(BASE + '/')
    page.wait_for_selector('text=Start by uploading a document')
    page.screenshot(path=shots+'01-empty.png')

    # Upload three documents
    page.set_input_files('input[type=file][multiple]', [S+'northwind-annual-report-fy2025.pdf', S+'travel-policy-v1.pdf', S+'acme-freight-msa.docx', S+'vendor-note-untrusted.md'])
    page.wait_for_function("document.querySelectorAll('aside li span.rounded.border').length >= 4 && [...document.querySelectorAll('aside li span.rounded.border')].every(e => e.textContent==='Ready')", timeout=60000)
    page.screenshot(path=shots+'02-uploaded.png')
    check('four documents ready', True)

    def ask(q):
        n = page.locator('main .prose-answer').count()
        page.fill('textarea', q); page.keyboard.press('Enter')
        page.wait_for_function(f"document.querySelectorAll('main .prose-answer').length > {n}", timeout=60000)
        last = page.locator('[data-answer]').last
        return last.inner_text()

    a = ask('What was the operating margin in Q3?')
    check('answer has a verified source with a page', 'SOURCES' in a and 'page 1' in a, a.replace('\n',' | ')[:300])
    page.screenshot(path=shots+'03-answer.png')

    a = ask('What is the hotel limit per night?')
    check('v1 hotel limit is 150', 'EUR 150' in a, a.replace('\n',' | ')[:200])

    a = ask('Who won the 2018 football world cup?')
    check('out-of-scope question is refused', 'Not found' in a or 'do not mention' in a, a.replace('\n',' | ')[:200])

    # Upload new version of travel policy
    row = page.locator('aside li', has_text='travel policy v1').first
    row.locator('button').first.click()
    with page.expect_file_chooser() as fc:
        row.locator('button:has-text("Upload new version")').click()
    fc.value.set_files(S+'travel-policy-v2.pdf')
    page.wait_for_selector('aside li:has-text("v2 ·")', timeout=60000)
    page.wait_for_function("![...document.querySelectorAll('aside li')].some(e => e.textContent.includes('processing'))", timeout=60000)
    time.sleep(1)
    a = ask('What is the hotel limit per night?')
    check('after replacing, answer comes from v2 only', 'EUR 180' in a and 'EUR 150' not in a and 'v2' in a, a.replace('\n',' | ')[:200])
    check('older answer marked outdated', page.locator('text=has been replaced by v2').count() > 0)
    page.screenshot(path=shots+'04-new-version.png')

    # Injection warning visible
    page.locator('aside li', has_text='vendor note untrusted').first.locator('button').first.click()
    check('prompt-injection warning shown', page.locator('text=tries to instruct an AI assistant').count() > 0)
    page.screenshot(path=shots+'05-warning.png')

    # Capture a document id for the cross-user test
    def file_paths():
        chat = page.request.get(BASE + '/api/conversations').json()['conversations'][0]['id']
        docs = page.request.get(BASE + '/api/documents?conversationId=' + chat).json()['documents']
        return {d['title']: '/api/documents/%s/file' % d['id'] for d in docs}
    check('answers show no file links', page.locator('[data-answer] a[href*="/api/documents/"]').count() == 0)
    doc_path = file_paths()['acme freight msa']

    # Delete the annual report -> its answer is redacted
    rep = page.locator('aside li', has_text='northwind annual report').first
    rep.locator('button').first.click()
    rep.locator('button:has-text("Delete")').first.click()
    rep.locator('button:has-text("Delete permanently")').click()
    page.wait_for_function("![...document.querySelectorAll('aside li')].some(e => e.textContent.toLowerCase().includes('northwind annual report'))", timeout=20000)
    page.wait_for_selector('text=a document it cited was deleted', timeout=10000)
    check('deleted document: citing answer redacted', True)
    page.screenshot(path=shots+'06-deleted.png')
    a = ask('What was the operating margin in Q3?')
    check('deleted content no longer answerable', '9.4%' not in a, a.replace('\n',' | ')[:200])

    # Chats are separate workspaces: a new chat has none of the first chat's files
    first_chat = page.request.get(BASE + '/api/conversations').json()['conversations'][0]
    check('first chat is named after its first question', 'operating margin' in first_chat['title'].lower(), first_chat['title'])
    page.click('button:has-text("New chat")')
    page.wait_for_selector('text=Start by uploading a document')
    check('a new chat starts with no files', page.locator('textarea').is_disabled() and page.locator('aside li span.rounded.border').count() == 0)
    page.set_input_files('input[type=file][multiple]', [S+'acme-freight-msa.docx'])
    page.wait_for_function("[...document.querySelectorAll('aside li span.rounded.border')].some(e => e.textContent==='Ready')", timeout=60000)
    a = ask('What is the hotel limit per night?')
    check("a chat can't see another chat's files", 'EUR 180' not in a and 'EUR 150' not in a, a.replace('\n',' | ')[:200])
    a = ask('What are the payment terms?')
    check('the second chat answers from its own file', 'acme freight msa' in a and 'northwind' not in a.lower(), a.replace('\n',' | ')[:200])
    second = [c for c in page.request.get(BASE + '/api/conversations').json()['conversations'] if c['id'] != first_chat['id']][0]

    # Rename the second chat
    row = page.locator('aside li.group', has_text=second['title']).first
    row.hover(); row.locator('[aria-label^="Rename chat"]').click()
    page.fill('input[aria-label="Chat name"]', 'Acme contract'); page.keyboard.press('Enter')
    page.wait_for_selector('aside li.group:has-text("Acme contract")')
    check('chat renamed', page.locator('main >> text=Acme contract').count() > 0)
    page.screenshot(path=shots+'07-two-chats.png')

    # Deleting a chat deletes its files
    msa_href = file_paths()['acme freight msa']
    row = page.locator('aside li.group', has_text='Acme contract').first
    row.hover(); row.locator('[aria-label^="Delete chat"]').click()
    row.locator('button:has-text("Delete chat")').click()
    page.wait_for_function("![...document.querySelectorAll('aside li.group')].some(e => e.textContent.includes('Acme contract'))", timeout=20000)
    r = page.request.get(BASE + msa_href.split('#')[0])
    check("deleting a chat deletes its files", r.status == 404, str(r.status))

    # Second user sees nothing and can't fetch first user's file
    ctx2 = b.new_context(viewport={'width': 1360, 'height': 860}); p2 = ctx2.new_page()
    p2.goto(BASE + '/login')
    assert p2.request.post(BASE + '/api/auth/dev-login', data=json.dumps({'email': 'bob' + email}), headers={'Content-Type': 'application/json'}).ok
    p2.goto(BASE + '/'); p2.wait_for_selector('text=Start by uploading a document')
    r = p2.request.get(BASE + doc_path)
    check("other user's file returns 404", r.status == 404, str(r.status))
    r = p2.request.get(BASE + '/api/documents?conversationId=' + first_chat['id'])
    check("other user's document list is empty", r.json()['documents'] == [], r.text()[:100])
    r = p2.request.get(BASE + '/api/conversations/' + first_chat['id'])
    check("other user's chat returns 404", r.status == 404, str(r.status))
    own_chat = p2.request.post(BASE + '/api/conversations', data='{}', headers={'Content-Type':'application/json'}).json()['conversation']['id']
    r = p2.request.post(BASE + '/api/documents', data=json.dumps({'pathname': 'users/someone-else/x.pdf','title':'x','fileName':'x.pdf','mimeType':'application/pdf','sizeBytes':10,'conversationId':own_chat}), headers={'Content-Type':'application/json'})
    check('cannot register a file outside own folder', r.status == 403, str(r.status))
    r = p2.request.post(BASE + '/api/chat', data='question=hi', headers={'Content-Type':'application/x-www-form-urlencoded'})
    check('form-encoded (CSRF-style) POST rejected', r.status == 415, str(r.status))
    anon = p.request.new_context()
    r = anon.get(BASE + '/api/conversations')
    check('anonymous request rejected', r.status == 401, str(r.status))
    b.close()

print('\n%d/%d passed' % (sum(1 for r in results if r[1]), len(results)))
