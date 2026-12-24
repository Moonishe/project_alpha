// Local profile fixtures for the demo only. SVG art and a generated PCM tune
// let a browser exercise image loading, seeking and track changes offline.
import type { ProfileGift, ProfileShowcase, ProfileTrack } from "../src/lib/ipc";
import { demoPersonalChannel } from "./peerInfo";

const svg = (drawing: string) => "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 128 128">' + drawing + '</svg>',
);
const gradient = (a: string, b: string) => '<defs><linearGradient id="g" x1="0" y1="0" x2="0.8" y2="1"><stop stop-color="' + a + '"/><stop offset="1" stop-color="' + b + '"/></linearGradient></defs>';
const shine = '<path fill="white" d="M99 7l3 11 10 3-10 3-3 11-3-11-10-3 10-3zM18 68l2 7 7 2-7 2-2 7-2-7-7-2 7-2z"/>';
const figure =
  '<path fill="#422948" d="M4 128q17-25 20-68C27 0 83-3 98 45q10 67 26 83z"/>' +
  '<path fill="#ffbe92" d="M55 68h23v37H55z"/><path fill="#eb826e" d="M55 77v4q9 10 23 11V78z"/>' +
  '<path fill="#ffca9f" d="M40 43q24-33 50-8l3 17q8-4 7 6t-8 10Q88 87 72 86T42 66Q34 69 33 56q0-6 7-4z"/>' +
  '<path fill="#422948" d="M37 69Q14 7 70 10q38 1 27 52l-7-15-19-18Q57 51 40 52z"/>' +
  '<path d="M52 54q4-3 9-1m14-1q5-3 9 0M65 72q6 5 11-1" fill="none" stroke="#813e46" stroke-width="2" stroke-linecap="round"/>' +
  '<path d="M58 59v3m21-4v3" stroke="#422948" stroke-width="3" stroke-linecap="round"/>' +
  '<circle cx="42" cy="69" r="4" fill="#ffe182"/><circle cx="93" cy="68" r="4" fill="#ffe182"/>';
const blouse =
  '<path fill="#6746a4" d="M12 128q4-28 33-33l10-3q13 12 23 0l12 4q19 6 28 32z"/>' +
  '<path fill="#fff1d1" d="M45 95l9-6 13 10 12-10 9 6-10 14-11-10-11 10z"/>';
export const portrait = svg(gradient("#ffc193", "#e2758a") +
  '<path fill="url(#g)" d="M0 0h128v128H0z"/><circle cx="102" cy="27" r="32" fill="#ffdcaa"/>' +
  figure + blouse + shine);

// Keep the previous photos visually distinct when testing the gallery offline.
export const summerPortrait = svg(gradient("#80deeb", "#ffdf9b") +
  '<path fill="url(#g)" d="M0 0h128v128H0z"/><circle cx="24" cy="32" r="18" fill="#fff5b3"/>' +
  '<path fill="#219aa3" d="M0 74h128v54H0z"/><path d="M0 101q21 5 35-1t42 0 51-4v32H0z" fill="#ffdaa0"/>' +
  '<path d="M5 82h12m-5 7h15m82-4h10m1-5h8" stroke="#cbfaf4" stroke-width="2" stroke-linecap="round"/>' +
  '<g transform="rotate(-7 67 70) translate(-4 3)">' + figure +
  '<path fill="#48284d" stroke="#fff3c9" stroke-width="1.7" d="M45 53q9-3 20 0v6a10 10 0 0 1-20 0zm27 0q9-3 20 0v6a10 10 0 0 1-20 0zm-7 3q4-2 7 0"/>' +
  '<path stroke="#a39bc6" d="m51 57 3-2m-2 7 7-6m18 1 3-2m-2 7 7-6" stroke-width="1.5" stroke-linecap="round"/>' +
  blouse.replace("#6746a4", "#ec6956") + '</g>');
export const eveningPortrait = svg(gradient("#232466", "#a763aa") +
  '<path fill="url(#g)" d="M0 0h128v128H0z"/><circle cx="105" cy="40" r="17" fill="#ffdfad"/>' +
  '<path d="M0 73h12V54h17v21h8V52h50v15h25v-6h16v67H0z" fill="#3a2f67"/>' +
  '<path d="M5 80h2m10-17h3m-3 7h3m96 0h5m-5 8h5" stroke="#ffca97" stroke-width="3"/>' +
  '<g transform="translate(134 6) scale(-1.06 1.06)">' + figure + blouse.replace("#6746a4", "#347d99") +
  '<path d="M33 49a33 33 0 0 1 66-4l-7-10Q64 26 33 49z" fill="#e68fb5"/>' +
  '<path d="M34 45q29-19 64-6" fill="none" stroke="#ffdbe5" stroke-width="9" stroke-linecap="round"/>' +
  '<circle cx="76" cy="14" r="9" fill="#ffedf0"/></g>' + shine);

const art: Record<string, string> = {
  heart: svg(gradient("#ffabc9", "#cc175d") +
    '<path d="M64 113C40 92 11 78 12 43 13 16 47 6 64 33 86 4 116 20 116 45 116 73 91 96 64 113Z" fill="url(#g)" stroke="#9b255e" stroke-width="4"/>' +
    '<path fill="#f15c93" d="M64 109 40 57l24-17 22 17z"/><path fill="#ffdbe8" d="m42 54-21-8q3-18 22-21l15 10z"/>' +
    '<path fill="#f98db0" d="m64 40 21-17 21 16-20 18z"/><path fill="#bc1d60" d="M22 55l18 8 19 39zM105 54 87 90l-17 13 19-42z"/>' + shine),
  planet: svg(gradient("#e7faff", "#8252e9") +
    '<circle cx="64" cy="62" r="42" fill="url(#g)" stroke="#573fa8" stroke-width="3"/>' +
    '<path d="M24 51q25 19 70-18M23 66q32 18 80-17M39 93q35 10 62-17" stroke="#976dee" stroke-width="7" opacity=".6" fill="none"/>' +
    '<path d="M26 63Q-7 92 19 91c39-2 123-52 90-53l-8 1" fill="none" stroke="#9f5c63" stroke-width="10" stroke-linecap="round"/>' +
    '<path d="M26 61Q-7 90 19 89c39-2 123-52 90-53l-8 1" fill="none" stroke="#fff09f" stroke-width="8" stroke-linecap="round"/>' + shine),
  crown: svg(gradient("#fff7ad", "#eb832d") +
    '<path fill="url(#g)" stroke="#9e5025" stroke-linejoin="round" stroke-width="4" d="M25 93 12 35l28 21 24-37 25 37 27-21-13 57z"/>' +
    '<path fill="#e17a23" d="M20 48 45 70 39 57l-10 28zM106 49 82 70l8-14 9 28z"/>' +
    '<rect x="22" y="83" width="84" height="20" rx="7" fill="#ffc84b" stroke="#9e5025" stroke-width="4"/>' +
    '<g fill="#fff2ab" stroke="#d77830" stroke-width="2"><circle cx="13" cy="33" r="7"/><circle cx="64" cy="17" r="7"/><circle cx="115" cy="33" r="7"/></g>' +
    '<path fill="#cb386a" stroke="#fcf4bc" stroke-width="4" d="m64 43 12 15-12 16-12-16z"/><path stroke="#fff5bc" stroke-width="4" stroke-linecap="round" d="M34 91h50"/>' + shine),
};
art.orbit = svg('<path fill="black" d="M76 6l10 27 27 10-27 10-10 27-10-27-27-10 27-10zM34 65l7 17 17 7-17 7-7 17-7-17-17-7 17-7zM93 80l4 10 10 4-10 4-4 10-4-10-10-4 10-4z"/>');
art.spark = svg('<path fill="black" d="M63 106C42 88 9 66 10 39c0-24 34-36 53-10 22-26 55-14 55 10 0 26-34 50-55 67z"/>');
art.cut = svg('<path fill="black" fill-rule="evenodd" d="m25 16-22 33 61 64 61-64-22-33zm3 10h21L35 43H16zm35 0L49 43h30zm15 0h22l12 17H92zM18 55h17l16 34zm30 0h32L64 94zm45 0h17L77 89z"/>');
const tracks: ProfileTrack[] = [
  ["Берег", "Розовые рассветы"], ["Акварель", "Линии света"], ["До утра", "Острова"],
].map(([title, artist], position) => ({
  id: String(4100 + position), title, artist, position, duration: 24, cover: String(4100 + position),
}));
for (const [i, [a, b]] of [["#264580", "#ff9779"], ["#5046a9", "#8cf9dc"], ["#d46a4e", "#ffe992"]].entries()) {
  art[4100 + i] = svg(gradient(a, b) + '<rect width="128" height="128" fill="url(#g)"/><circle cx="84" cy="50" r="26" fill="#ffe6a1"/>' +
    '<path fill="#1c3369" d="M0 60 44 39l18 18 66 12v59H0z"/><path fill="#191a42" d="M0 102 52 72l76-27v83H0z"/><path stroke="#ffb798" stroke-width="2" d="M35 91h84M28 97h65M41 104h33"/>');
}

const gifts: ProfileGift[] = [
  ["Планета", "planet", "#b99ffa", "#624dbb", "Сиреневый туман", "Орбита"],
  ["Сердце", "heart", "#ffa3b9", "#c4527a", "Малина", "Гранат"],
  ["Корона", "crown", "#ffe797", "#cb8638", "Янтарь", "Солнце"],
  ["Корона", "crown", "#fac0b2", "#9e4c91", "Закат", "Принцесса"],
  ["Планета", "planet", "#9cebdd", "#30779e", "Океан", "Лёд"],
  ["Сердце", "heart", "#ffa9d8", "#7e56b1", "Ирис", "Клубника"],
].map(([title, artwork, center, edge, backdrop, model], i) => ({
  key: "fixture-" + i, title, artwork, center, edge, backdrop, model,
  number: [1248, 603, 7611, 34, 268, 429][i], pinned: i === 0, date: Math.floor(Date.now() / 1000) - (i + 1) * 86400,
  symbol: { planet: "Созвездие", heart: "Валентинка", crown: "Бриллианты" }[artwork] || null,
  pattern: { planet: "orbit", heart: "spark", crown: "cut" }[artwork] || null,
  animation: artwork === "planet" ? "tgs" : null, patternAnimation: null,
  patternColor: ["#44268e", "#931445", "#98450b", "#6b185d", "#134978", "#542276"][i], textColor: "#ffffff",
  modelRarity: i === 0 ? "epic" : { permille: 15 }, backdropRarity: { permille: 21 }, symbolRarity: { permille: 8 },
  issued: 8261 + i, supply: 10000,
  sender: i % 2 ? null : "Максим Котов", senderId: i % 2 ? null : 1003,
  anonymous: !!(i % 2), stars: null, slug: null,
}));
export const showcase: ProfileShowcase = {
  music: tracks[0], giftCount: gifts.length,
  channel: demoPersonalChannel,
  accent: "#bd709c", darkAccent: "#c683b3",
};
export const demoProfile = {
  tracks, gifts, artwork: (id: string) => art[id] ?? null,
  animation: (id: string) => id === "planet" ? demoPlanet() : null,
};
// A small self-contained TGS fixture, drawn from shapes for this demo.
let planetFile: Promise<string> | undefined;
function demoPlanet() {
  return planetFile ??= (async () => {
    const fixed = (k: number | number[]) => ({ a: 0, k });
    const ellipse = (x: number, y: number, w: number, h: number) => ({ ty: "el", d: 1, p: fixed([x, y]), s: fixed([w, h]) });
    const fill = (...rgb: number[]) => ({ ty: "fl", c: fixed(rgb), o: fixed(100), r: 1 });
    const stroke = (w: number, ...rgb: number[]) => ({ ty: "st", c: fixed(rgb), w: fixed(w), o: fixed(100), lc: 2, lj: 2 });
    const transform = { ty: "tr", o: fixed(100), p: fixed([0,0]), a: fixed([0,0]), s: fixed([100,100]), r: fixed(0) };
    const shape = (...items: unknown[]) => ({ ty: "gr", it: [...items, transform] });
    const rotate = { a: 1, k: [-24, -37, -12, -24].map((angle, i) => ({
      t: i * 25, s: [angle], i: { x: [.5], y: [1] }, o: { x: [.5], y: [0] },
    })) };
    const arc = { ty: "sh", ks: { a: 0, k: { c: false, v: [[-60,0], [0,15], [60,0]],
      i: [[0,0], [-33,0], [0,8]], o: [[0,8], [33,0], [0,0]] } } };
    const animation = { v: "5.7.4", fr: 30, w: 128, h: 128, ip: 0, op: 75, assets: [],
      layers: [{ ind: 1, ty: 4, ip: 0, op: 75, st: 0, sr: 1, ao: 0, ks: {
        o: fixed(100), r: rotate, p: fixed([64,64,0]), a: fixed([0,0,0]), s: fixed([100,100,100]),
      }, shapes: [
        shape(arc, stroke(6, 1,.92,.55)),
        shape(ellipse(-10,-23,42,14), fill(.9,.9,1)),
        shape(ellipse(1,-4,76,19), fill(.63,.51,.92)),
        shape(ellipse(0,0,84,84), stroke(3,.34,.22,.6), fill(.74,.67,.98)),
        shape(ellipse(0,0,120,30), stroke(7,1,.86,.43)),
      ] }],
    };
    const stream = new Blob([JSON.stringify(animation)]).stream().pipeThrough(new CompressionStream("gzip"));
    return URL.createObjectURL(await new Response(stream).blob());
  })();
}

const songs = new Map<string, string>();
export function demoSong(id: string) {
  if (songs.has(id)) return songs.get(id);
  const song = tracks.find((t) => t.id === id);
  if (!song) throw new Error("Unknown demo track");
  const rate = 16000;
  const size = song.duration * rate;
  const bytes = new ArrayBuffer(44 + size * 2);
  const data = new DataView(bytes);
  for (const [at, str] of [[0, "RIFF"], [8, "WAVEfmt "], [36, "data"]] as const) {
    [...str].forEach((ch, index) => data.setUint8(at + index, ch.charCodeAt(0)));
  }
  [36 + size * 2, 16, rate, rate * 2, size * 2].forEach((value, i) => data.setUint32([4, 16, 24, 28, 40][i], value, true));
  [1, 1, 2, 16].forEach((value, i) => data.setUint16([20, 22, 32, 34][i], value, true));
  const notes = [0, 7, 12, 16, 14, 7, 9, 4, -5, 2, 7, 11, 12, 7, 2, 4];
  for (let i = 0; i < size; i++) {
    const step = (i / rate) * (2 + song.position * 0.5);
    const t = (step % 1) / (2 + song.position * 0.5);
    const hz = 196 * (2 ** ((notes[Math.floor(step) % notes.length] + 3 * song.position) / 12));
    const angle = 2 * Math.PI * t * hz;
    const envelope = Math.sin(Math.PI * (step % 1)) * Math.exp(-3 * t);
    data.setInt16(44 + i * 2, 4800 * envelope * (Math.sin(angle) + 0.2 * Math.sin(2 * angle)), true);
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  songs.set(id, url);
  return url;
}
