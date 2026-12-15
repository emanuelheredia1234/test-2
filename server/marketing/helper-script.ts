import { FIELDS_MARKER, HONEYPOT_FIELD } from './html';

/**
 * The helper injected into every served landing page (plain ES5, no globals besides a re-entry flag):
 *  - wires `<form data-lead-form>` elements that page scripts create after load (static ones are wired server-side);
 *  - asks for an email or phone number before posting, so visitors do not land on an error page;
 *  - ignores a second click while a submission is already on its way;
 *  - on `?thanks=1` hides the lead forms and reveals the `[data-thanks]` elements (or a plain thank-you note when the
 *    page has none).
 */
const SCRIPT = `(function () {
  'use strict';
  if (window.__rainmakerLeadHelper) return;
  window.__rainmakerLeadHelper = true;
  var ACTION = __ACTION__;
  var FIELDS = '${FIELDS_MARKER}';
  var query;
  try { query = new URLSearchParams(window.location.search); } catch (e) { query = null; }
  function param(name) { return (query && query.get(name)) || ''; }
  var channel = (param('ch') || param('utm_source')).slice(0, 40);
  var link = /^[A-Za-z0-9]{3,16}$/.test(param('l')) ? param('l') : '';

  function isLeadForm(el) { return !!el && el.nodeName === 'FORM' && el.hasAttribute('data-lead-form'); }
  function each(list, fn) { for (var i = 0; i < list.length; i++) fn(list[i], i); }
  function hidden(name, value) {
    var input = document.createElement('input');
    input.type = 'hidden'; input.name = name; input.value = value;
    return input;
  }
  function wire(form) {
    form.setAttribute('method', 'post');
    form.setAttribute('action', ACTION);
    form.removeAttribute('enctype');
    form.removeAttribute('target');
    if (form.querySelector('[' + FIELDS + ']')) return;
    var box = document.createElement('div');
    box.setAttribute(FIELDS, '');
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText = 'position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden';
    var trap = document.createElement('input');
    trap.type = 'text'; trap.name = '${HONEYPOT_FIELD}'; trap.tabIndex = -1; trap.autocomplete = 'off';
    box.appendChild(trap);
    box.appendChild(hidden('ch', channel));
    box.appendChild(hidden('l', link));
    form.insertBefore(box, form.firstChild);
  }
  function contactFields(form) { return form.querySelectorAll('[name="email"],[name="phone"]'); }
  function missingContact(form) {
    var fields = contactFields(form);
    if (!fields.length) return null;
    for (var i = 0; i < fields.length; i++) if (String(fields[i].value || '').trim()) return null;
    return fields[0];
  }
  function clearValidity(form) {
    each(contactFields(form), function (f) { if (f.setCustomValidity) f.setCustomValidity(''); });
  }

  document.addEventListener('input', function (e) {
    var form = e.target && e.target.form;
    if (isLeadForm(form)) clearValidity(form);
  }, true);

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!isLeadForm(form)) return;
    wire(form);
    var missing = missingContact(form);
    if (!missing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (missing.setCustomValidity && missing.reportValidity) {
      missing.setCustomValidity('Please enter your email address or phone number.');
      missing.reportValidity();
    } else if (missing.focus) {
      missing.focus();
    }
  }, true);

  window.addEventListener('submit', function (e) {
    var form = e.target;
    if (!isLeadForm(form) || e.defaultPrevented) return;
    if (form.hasAttribute('data-rm-sending')) { e.preventDefault(); return; }
    form.setAttribute('data-rm-sending', '');
    setTimeout(function () { form.removeAttribute('data-rm-sending'); }, 10000);
  });

  window.addEventListener('pageshow', function () {
    each(document.querySelectorAll('[data-rm-sending]'), function (f) { f.removeAttribute('data-rm-sending'); });
  });

  function reveal(el) {
    el.hidden = false;
    el.removeAttribute('hidden');
    el.removeAttribute('aria-hidden');
    if (el.style.display === 'none') el.style.display = '';
    if (window.getComputedStyle && window.getComputedStyle(el).display === 'none') el.style.display = 'block';
    if (!el.getAttribute('role')) el.setAttribute('role', 'status');
  }
  function showThanks() {
    var forms = document.querySelectorAll('[data-lead-form]');
    var notes = document.querySelectorAll('[data-thanks]');
    if (!notes.length && forms.length && forms[0].parentNode) {
      var note = document.createElement('div');
      note.setAttribute('data-thanks', '');
      note.textContent = 'Thank you! Your message has been sent.';
      note.style.cssText = 'margin:16px 0;padding:16px;border-radius:8px;background:#ecfdf5;color:#065f46;text-align:center';
      forms[0].parentNode.insertBefore(note, forms[0]);
      notes = [note];
    }
    each(notes, function (el) {
      for (var p = el.parentNode; p && p.nodeType === 1; p = p.parentNode) {
        if (isLeadForm(p)) { if (p.parentNode) p.parentNode.insertBefore(el, p); break; }
      }
    });
    each(forms, function (f) { f.style.display = 'none'; });
    each(notes, reveal);
    if (notes[0] && notes[0].scrollIntoView) notes[0].scrollIntoView({ block: 'center' });
  }
  if (param('thanks') === '1') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showThanks);
    else showThanks();
  }
})();`;

/** Safe to place inside a <script> element: no "</script", no "<!--". */
function scriptLiteral(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/**
 * The snippet placed before </body>. On the thank-you view a style element hides the forms immediately, so the
 * form does not flash before the script runs.
 */
export function helperSnippet(opts: { action: string; thanks: boolean }): string {
  const style = opts.thanks ? '<style data-rainmaker-helper>[data-lead-form]{display:none!important}</style>' : '';
  const script = SCRIPT.replace('__ACTION__', () => scriptLiteral(opts.action));
  return `${style}<script data-rainmaker-helper>${script}</script>`;
}
