// Who is logged in, and the form for logging in or signing up.
import { $ } from './page.js';

let session = null;
try { session = JSON.parse(localStorage.getItem('session')); } catch { /* storage is blocked, so a reload logs out */ }
let changed = () => {};
export const user = () => session?.user;

function setSession(next) {
  session = next;
  try {
    if (next) localStorage.setItem('session', JSON.stringify(next));
    else localStorage.removeItem('session');
  } catch { /* as above */ }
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
let signingUp = false;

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
  $('login-error').textContent = '';
  try {
    setSession(await call(`/api/auth/${signingUp ? 'signup' : 'login'}`, Object.fromEntries(new FormData(form))));
    $('login').close();
  } catch (err) {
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
  $('login').showModal();
  return new Promise((done) => { $('login').onclose = () => done(Boolean(session)); });
}

$('account').onclick = () => (session ? setSession(null) : logIn());
export function onAccount(fn) { changed = fn; setSession(session); }
