"""E2E: voice input. A stand-in speech engine replaces the browser's (no microphone in CI).
Run like e2e/run.py, then: python3 e2e/voice.py"""
import json, os, time
from playwright.sync_api import sync_playwright

S = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'samples') + '/'
BASE = os.environ.get('BASE_URL', 'http://localhost:3000')
results = []
def check(name, cond, detail=''):
    results.append(bool(cond)); print(('PASS ' if cond else 'FAIL ') + name, detail)

FAKE = """
class FakeRecognition {
  constructor() { window.__rec = this; }
  start() {
    window.__lang = this.lang;
    const words = ['What is the', 'What is the hotel limit per night'];
    words.forEach((t, i) => setTimeout(() => this.onresult && this.onresult({ resultIndex: 0, results: { length: 1, 0: { isFinal: i === 1, 0: { transcript: t } } } }), 100 * (i + 1)));
  }
  stop() { setTimeout(() => this.onend && this.onend(), 10); }
  abort() { this.onend && this.onend(); }
}
window.webkitSpeechRecognition = FakeRecognition; window.SpeechRecognition = FakeRecognition;
"""
DENIED = FAKE.replace("const words", "return setTimeout(() => { this.onerror({ error: 'not-allowed' }); this.onend(); }, 50); const words")
NONE = "delete window.SpeechRecognition; delete window.webkitSpeechRecognition;"

def session(b, script):
    ctx = b.new_context(viewport={'width': 1360, 'height': 900}); ctx.add_init_script(script); page = ctx.new_page()
    page.goto(BASE + '/login')
    page.request.post(BASE + '/api/auth/dev-login', data=json.dumps({'email': f'voice{time.time()}@example.com'}), headers={'Content-Type': 'application/json'})
    page.goto(BASE + '/'); page.wait_for_selector('text=Start by uploading a document')
    return ctx, page

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx, page = session(b, FAKE)
    check('mic is disabled until the chat has a file', page.locator('[aria-label="Ask by voice"]').is_disabled())
    page.set_input_files('input[type=file][multiple]', [S + 'travel-policy-v1.pdf'])
    page.wait_for_selector('aside li:has-text("Ready")', timeout=60000)
    page.click('[aria-label="Ask by voice"]')
    page.wait_for_selector('text=Listening…')
    check('listening state shows the privacy note', page.locator("text=speech service").count() > 0)
    page.wait_for_function("document.querySelector('textarea').value === 'What is the hotel limit per night'", timeout=5000)
    check('spoken words fill the box for editing', True)
    page.fill('textarea', page.input_value('textarea') + '?')
    page.click('form button:has-text("Ask")')
    page.wait_for_selector('main .prose-answer', timeout=30000)
    check('edited question is asked and answered', 'EUR 150' in page.locator('main .space-y-3').last.inner_text())
    check('listening stops after asking', page.locator('text=Listening…').count() == 0)
    check('listens in the browser language', page.evaluate('window.__lang') == 'en-US', page.evaluate('window.__lang'))
    ctx.close()

    ctx, page = session(b, DENIED)
    page.set_input_files('input[type=file][multiple]', [S + 'travel-policy-v1.pdf'])
    page.wait_for_selector('aside li:has-text("Ready")', timeout=60000)
    page.click('[aria-label="Ask by voice"]')
    page.wait_for_selector('text=Microphone access is blocked', timeout=5000)
    check('blocked microphone gives a clear message', True)
    ctx.close()

    ctx, page = session(b, NONE)
    check('no mic button where the browser has no speech recognition', page.locator('[aria-label="Ask by voice"]').count() == 0)
    ctx.close()
    b.close()
print(f'\n{sum(results)}/{len(results)} passed')
raise SystemExit(0 if all(results) else 1)
