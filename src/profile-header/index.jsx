import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import ProfileHeader from './ProfileHeader.jsx';

// Single mount + tiny external store. profile.html's existing code keeps
// owning data/privacy/relationship logic and pushes header state here;
// React owns the header DOM. Mounts once per profile document and updates
// in place, so instant switching / the retained profile frame keep working.

export const DEFAULT_STATE = {
  profileId: null,
  isOwner: false,
  skeleton: false,
  avatarSrc: '',
  coverSrc: '',
  displayName: '',
  handle: '',
  bioHtml: '',
  tagsHtml: '',
  verified: false,
  online: false,
  stats: { posts: '0', followers: '—', following: '—' },
  statsLocked: { posts: false, followers: false, following: false },
  statsEnabled: { posts: true, followers: false, following: false },
  action: { kind: 'none' },
  birthday: false,
};

let state = { ...DEFAULT_STATE };
const listeners = new Set();

function emit() {
  // Synchronous like the old direct DOM writes: profile navigation restores
  // scroll/panels immediately after identity renders and must not race a
  // deferred React paint.
  flushSync(() => listeners.forEach((fn) => fn(state)));
}

function update(partial) {
  if (!partial) return state;
  const patch = typeof partial === 'function' ? partial(state) : partial;
  if (!patch) return state;
  state = { ...state, ...patch };
  emit();
  return state;
}

function reset(partial) {
  state = { ...DEFAULT_STATE, ...(partial || {}) };
  emit();
  return state;
}

function App() {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    const fn = (next) => setCurrent(next);
    listeners.add(fn);
    setCurrent(state);
    return () => listeners.delete(fn);
  }, []);
  return <ProfileHeader state={current} />;
}

function mount() {
  const rootEl = document.getElementById('profileHeaderRoot');
  if (!rootEl || rootEl.dataset.fuHeaderMounted) return false;
  rootEl.dataset.fuHeaderMounted = '1';
  createRoot(rootEl).render(<App />);
  return true;
}

if (typeof window !== 'undefined') {
  window.FreeUpperProfileHeader = {
    update,
    reset,
    getState: () => state,
    mount,
    version: '2.5.24',
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
}
