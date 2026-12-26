// Who is logged in, and the form for logging in or signing up.
import { $ } from './page.js';

function stored() {
  try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } // storage is blocked, so a reload logs out
}
let session = stored();
let changed = () => {};
export const user = () => session?.user;

function setSession(next) {
  session = next;
  try {
    if (next) localStorage.setItem('session', JSON.stringify(next));
    else localStorage.removeItem('session');
  } catch { /* storage is blocked */ }
  $('account').textContent = next ? 'Log out' : 'Log in';
  changed();
}

// Calls the API as the fan who is logged in. With a body it is a POST.
export async function call(path, body) {
  const token = session?.token;
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 401 && token && token === session?.token) setSession(null); // the log in ran out
  throw Object.assign(new Error(data.error), { status: res.status, retryAfter: data.retryAfter });
}

const form = $('login').querySelector('form');
let signingUp = false, opened = 0;

function setMode(signUp) {
  signingUp = signUp;
  $('login-title').textContent = form.submit.textContent = signUp ? 'Sign up' : 'Log in';
  $('login-switch').textContent = signUp ? 'I have an account' : 'Create an account';
  $('name-field').hidden = form.name.disabled = !signUp;
  form.password.autocomplete = signUp ? 'new-password' : 'current-password';
  form.password.minLength = signUp ? 8 : 0;
  $('password-hint').hidden = !signUp;
  $('login-error').textContent = '';
}

function explain({ message, status, retryAfter }) {
  if (message === 'wrong_email_or_password') return 'That email and password don\'t match.';
  if (message === 'email_taken') return 'That email already has an account. Log in instead.';
  if (status === 429) return `Too many tries. Wait ${Math.ceil(retryAfter / 60)} min, then try again.`;
  if (status === 400) return `${message[0].toUpperCase()}${message.slice(1)}.`;
  return 'That didn\'t go through. Check your connection, then try again.';
}

form.onsubmit = async (event) => {
  event.preventDefault();
  if (form.submit.disabled) return;
  form.submit.disabled = true;
  const opening = opened;
  const isCurrent = () => $('login').open && opening === opened; // false once the fan cancels
  $('login-error').textContent = '';
  try {
    const next = await call(`/api/auth/${signingUp ? 'signup' : 'login'}`, Object.fromEntries(new FormData(form)));
    if (!isCurrent()) return;
    setSession(next);
    $('login').close();
  } catch (err) {
    if (!isCurrent()) return;
    $('login-error').textContent = explain(err);
  }
  form.submit.disabled = false;
};
$('login-switch').onclick = () => setMode(!signingUp);
$('login-cancel').onclick = () => $('login').close();

// Opens the form. Resolves to true once logged in, or false if the fan closes it.
export function logIn(signUp = false) {
  setMode(signUp);
  form.reset();
  form.submit.disabled = false;
  opened += 1;
  $('login').showModal();
  return new Promise((done) => { $('login').onclose = () => done(Boolean(session)); });
}

$('account').onclick = () => (session ? setSession(null) : logIn());
// Logging in or out in one tab does the same in the others.
window.addEventListener('storage', ({ key }) => { if (key === 'session' || key === null) setSession(stored()); });
export function onAccount(fn) { changed = fn; setSession(session); }
