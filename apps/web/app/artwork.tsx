const symbols = {
  hand: 'M7 13V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v7q0 7-6 7-4 0-6-3l-4-6q-1-2 1-2l3 2z',
  folder: 'M3 6V4h7l2 3h9v12H3V6zM3 10h18',
  device: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2zM10 7l5 4-5 4zM11 19h2',
  confirm: 'm4 12 5 5L20 6',
  bin: 'M4 6h16M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7',
  unlink: 'M4 4h16v12H4zM2 20h20M9 10h6',
  eraseCloud: 'M7 19a5 5 0 1 1 0-10 6 6 0 0 1 12 2 4 4 0 0 1-1 8m-8-4 5 5m-5 0 5-5',
  mute: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5',
  spin: 'M20 12a8 8 0 1 1-8-8M12 8v4l3 2',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  enter: 'M14 3h6v18h-6M2 12h13m-5-5 5 5-5 5',
  exit: 'M10 3H4v18h6M9 12h13m-5-5 5 5-5 5',
  privacy: 'M12 2Q8 5 4 5v6q0 7 8 11 8-4 8-11V5q-4 0-8-3zM9 12l2 2 4-5',
  next: 'M4 12h16m-7-7 7 7-7 7',
  send: 'M3 4l18 8-18 8 3-8zM6 12h15',
  save: 'M5 3h14v18l-7-5-7 5z',
  saved: 'M5 3h14v18l-7-5-7 5zM9 9l2 2 4-4',
  list: 'M8 3h12v15l-6-4-6 4zM4 6v15l9-4',
  edit: 'M15 5l4 4M4 16 17 3l4 4-13 13-5 1z',
  audio: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
  upload: 'M4 15v5h16v-5M12 3v12M7 8l5-5 5 5',
  scan: 'M3 8V4h5m8 0h5v4m0 8v4h-5m-8 0H3v-4M2 12h20',
  loop: 'M4 13V9q0-3 3-3h13l-3-3m3 3-3 3m3 2v4q0 3-3 3H4l3-3m-3 3 3 3',
  follow: 'M3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0M12 1v5m0 12v5M1 12h5m12 0h5M11 12h2',
  rewind: 'M5 8a9 9 0 1 1-1 8M5 3v5h5m1 1 5 3-5 3z',
  ask: 'M4 4h16v13H9l-5 4zM9 10h6m-3-3v6',
  reply: 'M10 5 3 11l7 6v-4q7 0 11 6 0-11-11-11z',
  help: 'M3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0m6-3a3 3 0 1 1 5 2l-2 2v1m0 3h.01',
  idea: 'M9 17q0-2-2-4a7 7 0 1 1 10 0q-2 2-2 4zM10 21h4M12 17v-5l-2-2m2 2 2-2',
  summary: 'M4 5h16M4 10h12M4 15h6M17 13q0 4-4 4 4 0 4 4 0-4 4-4-4 0-4-4z',
  inspect: 'M11 21H4V3h14v6M8 7h6m-6 4h3M13 15a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0m6 3 3 3',
  cite: 'M5 17h5v-6H6q0-3 4-5M5 17v-5q0-4 5-6m4 11h5v-6h-4q0-3 4-5m-5 11v-5q0-4 5-6',
  stop: 'M6 6h12v12H6z',
  queue: 'M4 5h16M4 10h16M4 15h6m4-1 6 3-6 3z',
  down: 'm6 9 6 6 6-6',
  more: 'M5 12a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m6.2 0a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m6.2 0a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0',
  refresh: 'M20 10a8 8 0 1 0-1 6m1-12v6h-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
  font: 'M2 19 8 5l6 14m-10-5h8m2 5 4-9 4 9m-6-3h4',
  speed: 'M4 18a10 10 0 1 1 16 0M12 14l5-6m-6 6a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
  close: 'M6 6l12 12M6 18 18 6',
  tune: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  library: 'M3 4v16m4-16v16m4-16v16m4-15 4-1 3 15-4 1z',
  listen: 'M3 15v-3a9 9 0 0 1 18 0v3M3 13h3a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2zm18 0h-3a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h1a2 2 0 0 0 2-2z',
  chat: 'M5 18a8 8 0 0 1-2-5V9a6 6 0 0 1 6-6h6a6 6 0 0 1 6 6v4a6 6 0 0 1-6 6H9l-5 3zM8 9h8m-8 4h5',
  user: 'M5 21a7 7 0 0 1 14 0M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  cloud: 'M8 18H6a5 5 0 1 1 1-10 6 6 0 0 1 12 2 4 4 0 1 1 0 8h-3m-4-6v9m-3-3 3 3 3-3',
  paper: 'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h6',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6v14',
  tree: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  back: 'M20 12H4m7-7-7 7 7 7',
  add: 'M5 12h14M12 5v14',
  play: 'M6 4l13 8-13 8z',
  pause: 'M7 4h3v16H7zM15 4h3v16h-3z',
};

export function Icon({ name }: { name: keyof typeof symbols }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" stroke="currentColor"
    strokeWidth="1.7" fill={name === 'play' || name === 'pause' ? 'currentColor' : 'none'} strokeLinecap="round" strokeLinejoin="round">
    <path d={symbols[name]} />
  </svg>;
}

// Local print plates. No resource lookup or storage of the seed.
const inks = [
  ['#f6e6c8','#ea865c','#b1c8b8','#579793','#21535a'],
  ['#dfebea','#dd7853','#9eafc3','#617990','#303f5c'],
  ['#d8e8d9','#e16e48','#92bcb0','#3e8982','#144f50'],
  ['#f4ddd2','#dc845b','#d9a88a','#ab6854','#613942'],
  ['#fae5be','#c3593e','#deb083','#a86946','#553d35'],
  ['#253e57','#f7d993','#536e87','#80a6b0','#162f43'],
  ['#dfdfc0','#e3a05a','#b0bb91','#74865e','#364e43'],
];

export function Artwork({ seed, book = false }: { seed: string; book?: boolean }) {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const [sky, sun, far, sea, ink] = inks[hash % inks.length];
  const dusk = sky === inks[5][0];
  const motif = hash % 3;
  const x = motif === 0 ? 60 : 141;
  return <svg aria-hidden="true" className={book ? 'cover' : 'landscape'}
    viewBox={book ? '0 0 210 294' : '0 64 210 140'} preserveAspectRatio="xMidYMid slice">
    <rect width="210" height="294" fill={sky} />
    <circle cx={x} cy={book ? 114 : 102} r={book ? 36 : 25} fill={sun} />
    <g fill={dusk ? sky : '#fffae5'} opacity=".65">
      <path d="M0 91h38l47 1-85 1zM89 120l72-1 49 1v1zM105 127l51-1 16 1z"/>
    </g>
    <path fill={far} d="M0 119q21 3 39 16t32 7l30-4q11-4 20 0t36-6l16-5 37-21v86H0z" />
    <path fill={sea} d="M0 135q16-4 39 7t53 9q17-6 40-5t35-8l43-8v165H0z" />
    <path fill={ink} d={motif === 0 ? 'M210 123l-28 9-13 2-18 12-26 9-18 4h103z' : 'M0 104l26 15 6 8 28 5 8 8 14 5 28 12H0z'} />
    <path fill={far} d="M0 159h210v2H0z" />
    <g stroke={dusk ? sun : '#fff7d6'} strokeLinecap="round">
      {Array.from({ length: 23 }, (_, i) => <path key={i} opacity={1 - i / 30}
        d={`M${x - 21 + (i * 31 % 29)} ${162 + i * 2.5}h${7 + i * 13 % 18}`} />)}
    </g>
    {motif === 1 ? <g transform="translate(39 90)">
      <path fill="#fff6d7" d="M0 49 4 9h7l5 41z" /><path fill={sun} d="M3 18h9l1 7H2zM1 33h13l1 7H1z" />
      <path fill={ink} d="M0 5 7 0l8 5h-3v6h3v2H0v-2h3V5z" /><path fill="#fff6d7" d="M5 5h5v6H5z" />
    </g> : <g transform={motif ? 'translate(73 148)' : 'translate(132 145)'}>
      <path fill="#fff9dc" d="M0 27 15 0v27zM17 7v20h9z"/><path fill={ink} d="M-3 29h33l-6 5H3z"/>
    </g>}
    <g fill="none" stroke={dusk ? sun : ink} strokeWidth="1.6" strokeLinecap="round">
      <path transform={motif ? 'translate(62 80)' : 'translate(138 85)'} d="M-9 0q8-1 11 5 3-7 12-8m2 12q5-1 7 3 2-4 8-5M-7 16q4 0 6 3 1-4 6-5" />
    </g>
    <path fill={ink} d="M0 219q22-8 49-8c41 0 66-21 98-13q32 5 63-17v113H0z"/>
    <g fill="none" stroke={sea} strokeWidth=".8">
      {Array.from({length: 9}, (_, i) => <path key={i} d={`M0 ${231+i*8}q41 -18 85 -13T210 ${204+i*9}`} />)}
    </g>
    {book && <><path fill={ink} opacity=".25" d="M0 0h9v294H0z"/><path stroke="#fff" opacity=".5" d="M10 0v294"/>
      <path fill="#fff6dc" d="M96 257q10-12 22-1l9-6v14l-9-6q-12 11-22-1Z"/><circle cx="103" cy="257" r="1.45" fill={ink} /></>}
  </svg>;
}
