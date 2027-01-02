import React, { useEffect, useMemo, useRef, useState } from 'react';

// Falling confetti rain for the birthday profile header. Purely decorative:
// pointer-events none, pauses while the document is hidden or the header is
// off-screen, and never renders for prefers-reduced-motion (the cap and pill
// still show, statically).
const COLORS = ['#7c3aed', '#a78bfa', '#c4b5fd', '#ffd34d', '#fb7185', '#ffffff'];
const SHAPES = ['rect', 'circle', 'petal'];

function buildPieces(count) {
  // Deterministic pseudo-random pieces so re-renders never reshuffle them.
  let seed = 20270102;
  const rnd = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  return Array.from({ length: count }, (_, i) => {
    const shape = SHAPES[i % SHAPES.length];
    const w = shape === 'circle' ? 6 + rnd() * 4 : 6 + rnd() * 5;
    return {
      id: i,
      shape,
      left: rnd() * 98,
      width: w,
      height: shape === 'rect' ? w * 1.7 : w,
      color: COLORS[i % COLORS.length],
      sway: rnd() * 90 - 45,
      duration: 4.6 + rnd() * 2.6,
      delay: rnd() * 1.6,
    };
  });
}

export default function BirthdayConfetti({ runId }) {
  const layerRef = useRef(null);
  const [paused, setPaused] = useState(false);
  const pieces = useMemo(() => buildPieces(38), []);

  useEffect(() => {
    const onVisibility = () => setPaused(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    let observer = null;
    if (layerRef.current && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(
        (entries) => setPaused(document.hidden || !entries[0].isIntersecting),
        { threshold: 0.01 }
      );
      observer.observe(layerRef.current);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (observer) observer.disconnect();
    };
  }, []);

  return (
    <div
      ref={layerRef}
      className={'fu-bday-confetti' + (paused ? ' fu-bday-paused' : '')}
      aria-hidden="true"
      data-birthday-confetti={runId}
    >
      {pieces.map((p) => (
        <span
          key={runId + '-' + p.id}
          className={'fu-bday-piece fu-bday-' + p.shape}
          style={{
            left: p.left + '%',
            width: p.width + 'px',
            height: p.height + 'px',
            background: p.color,
            '--fu-sway': p.sway + 'px',
            animationDuration: p.duration + 's',
            animationDelay: p.delay + 's',
          }}
        />
      ))}
    </div>
  );
}
