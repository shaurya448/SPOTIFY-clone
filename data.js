/* ============================================================
   DATA LAYER — tracks, albums, playlists, artists
   ============================================================ */

const PALETTES = [
  ['#1db954', '#0d2818'], ['#8b5cf6', '#1e1033'], ['#f59e0b', '#2b1700'],
  ['#ef4444', '#2b0a0a'], ['#3b82f6', '#0a1a33'], ['#ec4899', '#2b0a1d'],
  ['#14b8a6', '#06231f'], ['#f97316', '#2b1503'], ['#6366f1', '#13123a'],
  ['#84cc16', '#1a2607'], ['#06b6d4', '#04282e'], ['#d946ef', '#2b0a33'],
  ['#eab308', '#2b2305'], ['#f43f5e', '#2b0716'], ['#22c55e', '#062b13'],
  ['#a855f7', '#1f0a33']
];

function makeCoverDataURI(seed, label) {
  const p = PALETTES[seed % PALETTES.length];
  const shapes = seed % 4;
  let shapeSvg = '';
  if (shapes === 0) {
    shapeSvg = `<circle cx="${30+ (seed*7%40)}" cy="${30+(seed*13%40)}" r="55" fill="${p[0]}" opacity="0.55"/>`;
  } else if (shapes === 1) {
    shapeSvg = `<rect x="-20" y="${20+(seed*5%50)}" width="180" height="60" fill="${p[0]}" opacity="0.5" transform="rotate(${seed*9%45} 60 60)"/>`;
  } else if (shapes === 2) {
    shapeSvg = `<polygon points="60,5 115,115 5,115" fill="${p[0]}" opacity="0.5" transform="rotate(${seed*11%90} 60 60)"/>`;
  } else {
    shapeSvg = `<ellipse cx="60" cy="60" rx="${40+seed%20}" ry="${20+seed%15}" fill="${p[0]}" opacity="0.5" transform="rotate(${seed*17%180} 60 60)"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
    <defs>
      <linearGradient id="g${seed}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p[1]}"/>
        <stop offset="100%" stop-color="#000"/>
      </linearGradient>
    </defs>
    <rect width="120" height="120" fill="url(#g${seed})"/>
    ${shapeSvg}
    <rect width="120" height="120" fill="black" opacity="0.08"/>
  </svg>`;
  return 'data:image/svg+xml;base64,' + btoa(svg);
}

const WAVEFORMS = ['sine', 'triangle', 'sawtooth', 'square'];
const SCALES = {
  major: [0,2,4,5,7,9,11,12],
  minor: [0,2,3,5,7,8,10,12],
  pentatonic: [0,3,5,7,10,12,15,17],
  blues: [0,3,5,6,7,10,12,15],
  dorian: [0,2,3,5,7,9,10,12]
};
const SCALE_NAMES = Object.keys(SCALES);

function fingerprint(seed, durationSec) {
  const rand = mulberry32(seed);
  return {
    base: 110 * Math.pow(2, Math.floor(rand()*3)),
    scale: SCALE_NAMES[Math.floor(rand()*SCALE_NAMES.length)],
    waveform: WAVEFORMS[Math.floor(rand()*WAVEFORMS.length)],
    tempo: 80 + Math.floor(rand()*70),
    duration: durationSec,
    seedVal: seed
  };
}
function mulberry32(a) {
  return function() {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const ARTIST_NAMES = [
  'Nova Wilder', 'The Quiet Static', 'Lena Ashford', 'Glass Horizon',
  'Marcus Reign', 'Coral Drift', 'The Midnight Loop', 'Iris Vane',
  'Echo & Bloom', 'Devon Pryce', 'Saltwater Radio', 'Juno Mercer',
  'The Paper Planes', 'Asha Ronin', 'Velvet Static', 'Theo Marlowe'
];

const ALBUM_NAMES = [
  'Afterglow', 'Slow Motion', 'Paper Moons', 'Static Bloom', 'Low Tide',
  'Neon Fields', 'Quiet Hours', 'Glass Houses', 'Wildfire Season', 'Borrowed Light',
  'Open Roads', 'Velvet Dust', 'Northern Lights', 'Empty Rooms', 'Golden Hour',
  'Far From Home'
];

const TRACK_TITLE_PARTS_A = ['Midnight', 'Velvet', 'Golden', 'Electric', 'Quiet', 'Neon', 'Paper', 'Wild', 'Slow', 'Broken', 'Endless', 'Hollow', 'Bright', 'Faded', 'Lonely', 'Crimson'];
const TRACK_TITLE_PARTS_B = ['Skyline', 'Static', 'Heart', 'Roads', 'Echo', 'Bloom', 'Horizon', 'Memory', 'Rain', 'Smoke', 'Light', 'Glass', 'River', 'Fire', 'Shadow', 'Drift'];

function genTitle(seed) {
  const r = mulberry32(seed * 991);
  return TRACK_TITLE_PARTS_A[Math.floor(r()*16)] + ' ' + TRACK_TITLE_PARTS_B[Math.floor(r()*16)];
}

const ARTISTS = ARTIST_NAMES.map((name, i) => ({
  id: 'artist-' + i,
  name,
  cover: makeCoverDataURI(i + 100, name),
  accentColor: PALETTES[(i + 100) % PALETTES.length][0],
  monthlyListeners: 800000 + Math.floor(mulberry32(i*55)() * 9000000)
}));

let trackSeed = 1;
const ALL_TRACKS = [];
const ALBUMS = ALBUM_NAMES.map((albumName, ai) => {
  const artist = ARTISTS[ai % ARTISTS.length];
  const trackCount = 6 + (ai % 5);
  const tracks = [];
  const accentColor = PALETTES[ai % PALETTES.length][0];
  for (let t = 0; t < trackCount; t++) {
    const seed = trackSeed++;
    const dur = 150 + Math.floor(mulberry32(seed)() * 110);
    const track = {
      id: 'track-' + seed,
      title: genTitle(seed),
      artist: artist.name,
      artistId: artist.id,
      album: albumName,
      albumId: 'album-' + ai,
      duration: dur,
      cover: makeCoverDataURI(ai, albumName),
      accentColor,
      fp: fingerprint(seed, dur),
      plays: Math.floor(mulberry32(seed*3)() * 50000000)
    };
    tracks.push(track);
    ALL_TRACKS.push(track);
  }
  return {
    id: 'album-' + ai,
    title: albumName,
    artist: artist.name,
    artistId: artist.id,
    cover: makeCoverDataURI(ai, albumName),
    accentColor,
    year: 2018 + (ai % 8),
    tracks
  };
});

function pickTracks(count, offset, step) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(ALL_TRACKS[(offset + i * step) % ALL_TRACKS.length]);
  }
  return out;
}

const FEATURED_PLAYLISTS = [
  { id: 'pl-feat-0', title: 'Daily Mix 1', desc: 'Nova Wilder, Glass Horizon and more', cover: makeCoverDataURI(20, 'Daily Mix 1'), accentColor: PALETTES[20 % PALETTES.length][0], tracks: pickTracks(20, 0, 3) },
  { id: 'pl-feat-1', title: 'Chill Hits', desc: 'Kick back to the best chill hits.', cover: makeCoverDataURI(21, 'Chill Hits'), accentColor: PALETTES[21 % PALETTES.length][0], tracks: pickTracks(20, 5, 4) },
  { id: 'pl-feat-2', title: 'Discover Weekly', desc: 'Your weekly mixtape of fresh music.', cover: makeCoverDataURI(22, 'Discover Weekly'), accentColor: PALETTES[22 % PALETTES.length][0], tracks: pickTracks(20, 9, 5) },
  { id: 'pl-feat-3', title: 'Deep Focus', desc: 'Keep calm and focus with ambient sounds.', cover: makeCoverDataURI(23, 'Deep Focus'), accentColor: PALETTES[23 % PALETTES.length][0], tracks: pickTracks(20, 2, 7) },
  { id: 'pl-feat-4', title: 'Roads Less Traveled', desc: 'Indie roads, slow drives.', cover: makeCoverDataURI(24, 'Roads Less Traveled'), accentColor: PALETTES[24 % PALETTES.length][0], tracks: pickTracks(20, 13, 2) },
  { id: 'pl-feat-5', title: 'Evening Acoustic', desc: 'Unplug and unwind.', cover: makeCoverDataURI(25, 'Evening Acoustic'), accentColor: PALETTES[25 % PALETTES.length][0], tracks: pickTracks(20, 7, 6) },
  { id: 'pl-feat-6', title: 'Throwback Mix', desc: 'Tracks you used to love.', cover: makeCoverDataURI(26, 'Throwback Mix'), accentColor: PALETTES[26 % PALETTES.length][0], tracks: pickTracks(20, 17, 3) },
  { id: 'pl-feat-7', title: 'Late Night Drive', desc: 'For the long way home.', cover: makeCoverDataURI(27, 'Late Night Drive'), accentColor: PALETTES[27 % PALETTES.length][0], tracks: pickTracks(20, 11, 9) },
];

const GENRES = ['Pop', 'Hip-Hop', 'Indie', 'Electronic', 'Rock', 'R&B', 'Chill', 'Focus', 'Jazz', 'Sleep', 'Workout', 'Party'];

const GENRE_BROWSE = [
  { name: 'Pop', color: '#e13300', color2: '#af2800' },
  { name: 'Hip-Hop', color: '#8d67ab', color2: '#6a4e88' },
  { name: 'Indie', color: '#477d95', color2: '#2d5f78' },
  { name: 'Electronic', color: '#0d73ec', color2: '#0857b8' },
  { name: 'Rock', color: '#ba2424', color2: '#8e1717' },
  { name: 'R&B', color: '#e8115b', color2: '#b50e49' },
  { name: 'Chill', color: '#1e3264', color2: '#142248' },
  { name: 'Focus', color: '#503750', color2: '#382538' },
  { name: 'Jazz', color: '#d84000', color2: '#a63200' },
  { name: 'Sleep', color: '#4b3574', color2: '#321f55' },
  { name: 'Workout', color: '#e8115b', color2: '#b50e49' },
  { name: 'Party', color: '#bc5d00', color2: '#8e4600' },
  { name: 'Acoustic', color: '#608108', color2: '#435b06' },
  { name: 'Latin', color: '#dc148c', color2: '#a80e6a' },
  { name: 'Classical', color: '#006450', color2: '#004737' },
  { name: 'Soul', color: '#477d95', color2: '#2d5f78' },
];

function createDefaultUserPlaylists() {
  return [
    { id: 'pl-user-liked', title: 'Liked Songs', isLiked: true, cover: null, tracks: [], desc: 'Your favorite tracks' }
  ];
}
