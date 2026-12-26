// Ask the match, and fan chat.
import { call, logIn, user } from './account.js';
import { $, el, matchApi } from './page.js';
import { insertNewest } from './state.js';

const KEEP = 100; // messages on the page

const problems = {
  login_required: 'Log in again, then send it.',
  message_not_allowed: 'That message breaks the chat rules, so it wasn\'t sent. Change it, then try again.',
};

function explain({ message, status, retryAfter }) {
  if (status === 429) return `That's a lot at once. Try again in ${retryAfter} ${retryAfter === 1 ? 'second' : 'seconds'}.`;
  if (status === 400) return 'Write 1 to 280 characters.';
  return problems[message] ?? 'That didn\'t go through. Check your connection, then try again.';
}

// A form with one line of text. The text stays in place until it has been sent.
function setUp(form, path, waiting, onDone) {
  const [input, button] = form.elements;
  const note = form.querySelector('[role=status]');
  let sending = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = input.value;
    if (sending || (!user() && !await logIn(true))) return;
    sending = true;
    button.setAttribute('aria-disabled', true); // not `disabled`, which would lose the keyboard's place
    note.textContent = waiting;
    try {
      note.replaceChildren(...onDone(await call(matchApi + path, { [input.name]: text }), text));
      if (input.value === text) input.value = ''; // or the fan is already writing the next one
    } catch (err) {
      note.textContent = explain(err);
    }
    sending = false;
    button.setAttribute('aria-disabled', false);
  };
}

setUp($('ask'), '/ask', 'Looking it up', ({ answer }, question) => [el('b', { text: question }), el('span', { text: answer })]);
setUp($('chat-form'), '/chat', 'Sending', ({ message }) => { onChat(message); return ['Sent.']; });

// A fan's own message comes back twice: as the reply, and live.
export function onChat({ id, name, text, createdAt }) {
  if ($(`chat-${id}`)) return;
  const time = new Date(createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const item = el('li', { id: `chat-${id}` }, el('b', { text: name }), ' ', el('time', { dateTime: createdAt, text: time }), el('p', { text }));
  item.dataset.order = id;
  insertNewest($('messages'), item);
  if ($('messages').children.length > KEEP) $('messages').lastChild.remove();
  $('chat-empty').hidden = true;
}

// Run on every connect. It brings the latest 50, so older ones go: there could be a gap between.
export async function refresh() {
  const empty = $('chat-empty');
  try {
    const { messages } = await call(`${matchApi}/chat`);
    for (const item of [...$('messages').children]) if (Number(item.dataset.order) < messages[0]?.id) item.remove();
    messages.forEach(onChat);
    empty.textContent = 'No messages yet. Say hello.';
    empty.hidden = $('messages').children.length > 0;
  } catch {
    empty.replaceChildren('The chat could not be loaded. ', el('button', { type: 'button', className: 'plain', text: 'Try again', onclick: refresh }));
    empty.hidden = false;
  }
}
