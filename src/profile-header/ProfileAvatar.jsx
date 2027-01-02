import React, { useState } from 'react';

// The existing FreeUpper profile avatar, unchanged: 108px wrap, purple
// gradient ring, ring gap, image, online dot. On the owner's birthday it
// gains only the celebration layer: light travelling through the existing
// purple ring and a tilted coral celebration cap.
export default function ProfileAvatar({ avatarSrc, online, skeleton, birthday, onTap }) {
  const [failedSrc, setFailedSrc] = useState(null);
  const showSrc = avatarSrc && failedSrc !== avatarSrc ? avatarSrc : undefined;

  return (
    <div
      className={
        'avatar-wrap' +
        (skeleton ? ' skl-avatar' : '') +
        (birthday ? ' fu-bday-avatar' : '')
      }
      id="avatarWrap"
      onClick={onTap}
    >
      <div className="avatar-ring"></div>
      {birthday ? <span className="fu-bday-ring-light" aria-hidden="true"></span> : null}
      <div className="avatar-ring-gap"></div>
      <img
        className="avatar-img"
        id="profileAvatar"
        src={showSrc}
        alt=""
        style={
          showSrc
            ? undefined
            : { background: 'linear-gradient(135deg,#1a1035,#3b1a6b)' }
        }
        onError={() => setFailedSrc(avatarSrc)}
      />
      {birthday ? (
        <span className="fu-bday-cap" aria-hidden="true">
          <span className="fu-bday-cap-cone"></span>
          <span className="fu-bday-cap-dot" style={{ left: 27, top: 34, width: 7, height: 7 }}></span>
          <span className="fu-bday-cap-dot" style={{ left: 40, top: 50, width: 6, height: 6 }}></span>
          <span className="fu-bday-cap-dot" style={{ left: 19, top: 56, width: 5, height: 5 }}></span>
          <span className="fu-bday-cap-pom"></span>
          <span className="fu-bday-cap-brim"></span>
        </span>
      ) : null}
      <div
        className="online-dot"
        id="onlineDot"
        style={{ display: online ? 'block' : 'none' }}
      ></div>
    </div>
  );
}
