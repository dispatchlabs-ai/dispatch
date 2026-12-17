// Illustrated stand-ins for the portraits normally provided by the host.
export function Portrait({ name }: { name: string }) {
  const ellis = name === 'Ellis',
    curls = name === 'Mira',
    bob = name === 'June';
  const skin = curls ? '#98573c' : bob ? '#efb38b' : ellis ? '#eec39e' : '#ce895e';
  const hair = curls ? '#2f212a' : bob ? '#713623' : ellis ? '#584032' : '#292730';
  const shirt = ellis ? '#293a56' : curls ? '#eeb269' : bob ? '#8c4b56' : '#27786a';
  return (
    <span className="duo-portrait" aria-hidden="true">
      <svg viewBox="0 0 48 48" width="36" height="36">
        <circle cx="24" cy="24" r="24" fill={ellis ? '#f1e6d8' : curls ? '#e6dcf6' : bob ? '#ffddd0' : '#d2ebe4'} />
        {bob && <path fill={hair} d="M9 19Q10 4 24 4t15 15l2 16H7z" />}
        {curls &&
          [11, 18, 25, 32, 37].map((x, i) => <circle key={x} fill={hair} cx={x} cy={8 + Math.abs(i - 2) * 4} r="8" />)}
        <path fill={shirt} d="M2 52q3-17 18-18h8q15 1 18 18" />
        <path fill={skin} d="M19 28h10v7q-5 8-10 0z" />
        {ellis && (
          <>
            <path fill="#fff" d="M17 34l7 14 7-14-7 3z" />
            <path fill="#934b3c" d="M18 35l6 2 6-2v6l-6-2-6 2z" />
          </>
        )}
        <path fill={skin} d="M12 20a3 3 0 0 0 0 7q2 7 12 7t12-7a3 3 0 0 0 0-7Q36 8 24 8T12 20" />
        <path
          fill={hair}
          d={bob ? 'M11 23Q7 5 24 5t13 18l-9-12q-4 6-14 8z' : 'M12 23Q5 12 14 9q2-6 11-5 17 0 11 19l-5-11q-5 5-16 5z'}
        />
        {ellis && (
          <path d="M14 13Q17 7 26 7m-5 6 8-5" fill="none" stroke="#a98a72" strokeWidth="2" strokeLinecap="round" />
        )}
        <path d="M16 20q2-1 4 0m8 0q2-1 4 0" stroke={hair} strokeWidth="1.6" fill="none" strokeLinecap="round" />
        {[18, 30].map((x) => (
          <ellipse key={x} cx={x} cy="23.5" rx="1.35" ry="1.9" fill="#2d2023" />
        ))}
        {ellis && <path fill={hair} d="M24 26q-3-1-5 1l-2 1q4 2 7 0 3 2 7 0l-2-1q-2-2-5-1" />}
        <path d="M21.5 30q2.5 2 5 0" stroke="#78392d" strokeWidth="1.3" fill="none" strokeLinecap="round" />
        {!ellis && !bob && !curls && (
          <g fill="none" stroke={hair} strokeWidth="1.3">
            <circle cx="18" cy="24" r="4.5" />
            <circle cx="30" cy="24" r="4.5" />
            <path d="M22.5 23h3" />
          </g>
        )}
      </svg>
    </span>
  );
}
