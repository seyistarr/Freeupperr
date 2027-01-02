import React, { useEffect, useRef, useState } from 'react';
import ProfileAvatar from './ProfileAvatar.jsx';
import BirthdayConfetti from './BirthdayConfetti.jsx';

// React owns ONLY the profile header above the tabs. It renders the exact
// existing FreeUpper design with the exact existing CSS classes (the header
// CSS still lives in profile.html); the only new appearance is the birthday
// layer. All data, privacy, relationship mutation and tap behaviour stay in
// profile.html's existing code, which feeds this component through
// window.FreeUpperProfileHeader.update(...) and receives taps through the
// same global handlers the old markup called.

function t(key) {
  return typeof window !== 'undefined' && window.fuT ? window.fuT(key) : key;
}

function callGlobal(name, ...args) {
  if (typeof window !== 'undefined' && typeof window[name] === 'function') {
    return window[name](...args);
  }
  return undefined;
}

function navigate(path) {
  const win =
    (typeof window !== 'undefined' &&
      window.FreeUpperScreen &&
      window.FreeUpperScreen.navigationWindow) ||
    window;
  win.location.href = path;
}

const CONFETTI_MS = 7000;

export default function ProfileHeader({ state }) {
  const {
    profileId,
    isOwner,
    skeleton,
    avatarSrc,
    coverSrc,
    displayName,
    handle,
    bioHtml,
    tagsHtml,
    verified,
    online,
    stats,
    statsLocked,
    statsEnabled,
    action,
    birthday,
  } = state;

  const [coverFailedSrc, setCoverFailedSrc] = useState(null);
  const showCover = coverSrc && coverFailedSrc !== coverSrc ? coverSrc : null;

  // Confetti rain runs for the first seconds of a birthday profile, then
  // fades so the profile stays clean. Tapping the birthday pill replays it.
  // Avatar tap keeps its existing viewer behaviour untouched.
  const [confettiRun, setConfettiRun] = useState(0);
  const [confettiOn, setConfettiOn] = useState(false);
  const confettiTimer = useRef(null);
  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const startConfetti = () => {
    if (reducedMotion) return;
    setConfettiRun((n) => n + 1);
    setConfettiOn(true);
    if (confettiTimer.current) clearTimeout(confettiTimer.current);
    confettiTimer.current = setTimeout(() => setConfettiOn(false), CONFETTI_MS);
  };

  useEffect(() => {
    if (birthday) startConfetti();
    else {
      setConfettiOn(false);
      if (confettiTimer.current) clearTimeout(confettiTimer.current);
    }
    return () => {
      if (confettiTimer.current) clearTimeout(confettiTimer.current);
    };
    // Replay once per birthday profile shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [birthday, profileId]);

  const statBox = (key, boxId, valueId, label, onTap) => (
    <div
      className={'stat' + (statsLocked[key] ? ' locked' : '')}
      id={boxId}
      onClick={statsEnabled[key] && !statsLocked[key] ? onTap : undefined}
    >
      <div
        className={'stat-n' + (skeleton ? ' skl-line skl-stat' : '')}
        id={valueId}
      >
        {skeleton ? '' : stats[key]}
      </div>
      <div className="stat-l" data-i18n={label}>
        {t(label)}
      </div>
    </div>
  );

  const renderAction = () => {
    if (!action || action.kind === 'none') return null;
    if (action.kind === 'skeleton') {
      return (
        <React.Fragment>
          <div className="skl-block skl-btn"></div>
          <div className="skl-block skl-btn"></div>
        </React.Fragment>
      );
    }
    if (action.kind === 'guest') {
      return (
        <React.Fragment>
          <button
            className="act-btn act-follow"
            onClick={() => callGlobal('showToast', t('Please sign in to follow'), 'o')}
          >
            {t('Follow')}
          </button>
          <button
            className="act-btn act-msg"
            data-i18n="Message"
            onClick={() => callGlobal('showToast', t('Please sign in to message'), 'o')}
          >
            {t('Message')}
          </button>
        </React.Fragment>
      );
    }
    if (action.kind === 'unblock') {
      return (
        <button
          className="act-btn"
          id="unblockProfileBtn"
          style={{ background: 'var(--inp)', border: '1.5px solid var(--brd2)', color: 'var(--text)' }}
          data-i18n="Unblock"
          disabled={!!action.disabled}
          onClick={() => callGlobal('unblockUserFromProfile')}
        >
          {t(action.label || 'Unblock')}
        </button>
      );
    }
    if (action.kind === 'incoming-request') {
      return (
        <React.Fragment>
          <button
            className="act-btn act-follow"
            id="approveIncomingFollow"
            disabled={!!action.disabled}
            onClick={() => callGlobal('resolveIncomingFollowRequest', true)}
          >
            {t('Accept Request')}
          </button>
          <button
            className="act-btn act-msg"
            id="declineIncomingFollow"
            disabled={!!action.disabled}
            onClick={() => callGlobal('resolveIncomingFollowRequest', false)}
          >
            {t('Decline')}
          </button>
        </React.Fragment>
      );
    }
    if (action.kind === 'unavailable') {
      return (
        <button className="act-btn" disabled>
          {t('Relationship unavailable')}
        </button>
      );
    }
    // relationship (including the known-relationship paint and the
    // skeleton-follow + Message paint while the relationship loads)
    return (
      <React.Fragment>
        {action.followSkeleton ? (
          <div className="skl-block skl-btn"></div>
        ) : (
          <button
            className={'act-btn ' + (action.followClass || 'act-follow')}
            id="followBtn"
            data-following={String(!!action.following)}
            data-i18n={action.label}
            disabled={!!action.disabled}
            onClick={() => callGlobal('handleFollow')}
          >
            {t(action.label)}
          </button>
        )}
        <button
          className="act-btn act-msg"
          data-i18n="Message"
          disabled={!!action.messageDisabled}
          onClick={() => navigate('/messages?uid=' + encodeURIComponent(profileId || ''))}
        >
          {t('Message')}
        </button>
      </React.Fragment>
    );
  };

  return (
    <React.Fragment>
      {/* Header (overlay on cover) */}
      <div className="profile-header">
        <div className="header-left">
          <button
            className="header-back"
            onClick={() => window.history.back()}
            aria-label={t('Back')}
            data-i18n="Back"
            data-i18n-attr="aria-label"
          >
            <svg viewBox="0 0 24 24">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <a className="header-brand" href="/home">
            <img src="/freeupper.png" alt="" />
            <span>FreeUpper</span>
          </a>
        </div>
        <div className="header-actions">
          <button
            className="header-btn"
            id="shareProfileBtn"
            title={t('Share Profile')}
            onClick={() =>
              callGlobal(isOwner ? 'openShareModal' : 'openShareOtherModal')
            }
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
              <polyline points="16 6 12 2 8 6" />
              <line x1="12" y1="2" x2="12" y2="15" />
            </svg>
          </button>
          {isOwner ? (
            <button
              className="header-btn fw-owner-only"
              onClick={() => navigate('/settings')}
              title={t('Settings')}
              data-i18n="Settings"
              data-i18n-attr="title"
            >
              <svg viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>

      {/* Cover Photo */}
      <div
        className="profile-cover"
        id="profileCoverWrap"
        onClick={() => callGlobal('handleCoverTap')}
      >
        <img
          className="cover-img"
          id="profileCover"
          src={showCover || undefined}
          alt=""
          style={{ display: showCover ? 'block' : 'none' }}
          onError={() => setCoverFailedSrc(coverSrc)}
        />
        {birthday ? (
          <button
            type="button"
            className="fu-bday-pill"
            data-i18n="Birthday today"
            onClick={(e) => {
              e.stopPropagation();
              startConfetti();
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 0l2.6 9.4L24 12l-9.4 2.6L12 24l-2.6-9.4L0 12l9.4-2.6z" fill="#ffd34d" />
            </svg>
            {t('Birthday today')}
          </button>
        ) : null}
        {isOwner ? (
          <div
            className="cover-edit-btn fw-owner-only"
            id="coverEditBtn"
            title={t('Change cover photo')}
            onClick={(e) => {
              e.stopPropagation();
              callGlobal('triggerCoverFilePicker');
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          </div>
        ) : null}
      </div>

      {/* Hero */}
      <div className="profile-hero">
        <ProfileAvatar
          avatarSrc={avatarSrc}
          online={online}
          skeleton={skeleton}
          birthday={birthday}
          onTap={() => callGlobal('handleAvatarTap')}
        />
        <div className="display-name-row">
          <span
            className={'display-name' + (skeleton ? ' skl-line skl-name' : '')}
            id="displayName"
          >
            {skeleton ? '' : displayName}
          </span>
          {/* FreeUpper's real seal-shaped verified badge (global.css). */}
          <span
            className={'verified-badge' + (verified && !skeleton ? '' : ' hidden')}
            id="verifiedBadge"
          >
            <svg viewBox="0 0 24 24">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </span>
          {isOwner ? (
            <button
              className="edit-pen fw-owner-only"
              onClick={() => callGlobal('openEditModal')}
              title={t('Edit profile')}
              data-i18n="Edit profile"
              data-i18n-attr="title"
            >
              <svg viewBox="0 0 24 24">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
              </svg>
            </button>
          ) : null}
        </div>
        <div
          className={'hero-handle' + (skeleton ? ' skl-line skl-name' : '')}
          id="headerUsername"
        >
          {skeleton ? '' : handle}
        </div>
        <p
          className={'hero-bio' + (skeleton ? ' skl-line skl-bio' : '')}
          id="heroBio"
          dangerouslySetInnerHTML={{ __html: skeleton ? '' : bioHtml || '' }}
        ></p>
        <div
          className="role-tags"
          id="roleTags"
          dangerouslySetInnerHTML={{ __html: skeleton ? '' : tagsHtml || '' }}
        ></div>
      </div>

      {/* Stats */}
      <div className="stats-row">
        {statBox('posts', 'statPostsBox', 'statPosts', 'Posts', () =>
          callGlobal('openPostsModal')
        )}
        {statBox('followers', 'statFollowersBox', 'statFollowers', 'Followers', () =>
          callGlobal('openFollowModal', 'followers')
        )}
        {statBox('following', 'statFollowingBox', 'statFollowing', 'Following', () =>
          callGlobal('openFollowModal', 'following')
        )}
      </div>

      <div className="action-row" id="actionRow">
        {renderAction()}
      </div>

      {birthday && confettiOn && !reducedMotion ? (
        <BirthdayConfetti runId={confettiRun} />
      ) : null}
    </React.Fragment>
  );
}
