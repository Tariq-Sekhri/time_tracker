// @ts-nocheck
// Generated from the Wrapped prototype by time-wrapped-categories/tools/export_demo.py. Edit the prototype, not this file.
// Every value is passed through esc() before it reaches the HTML.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => Math.round(n).toLocaleString('en-US');
const fmtH = h => h >= 10 ? fmt(h) + 'h' : (Math.round(h * 10) / 10) + 'h';
const MON = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const dateStr = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', {month:'long', day:'numeric'});
const hourStr = h => h === 0 ? 'midnight' : h === 12 ? 'noon' : (h % 12) + (h < 12 ? 'am' : 'pm');
const CK = {gaming:'var(--gaming)', watching:'var(--watching)', music:'var(--music)', coding:'var(--coding)', social:'var(--social)', browsing:'#ff7300', misc:'#8a8a94'};
const col = s => CK[s.key] || s.color || '#8a8a94';

function rankList(items, valFn, subFn, max) {
  const top = items[0] ? (items[0].hours || items[0].plays) : 1;
  return `<ol class="list">${items.slice(0, 5).map((it, i) => `
    <li class="a a${i + 3}"><span class="n">${i + 1}</span>
      <span class="t"><span>${esc(it.name || it.song)}</span>${subFn ? `<em>${esc(subFn(it))}</em>` : ''}
      <span class="bar" style="--w:${((it.hours || it.plays) / top).toFixed(3)}"></span></span>
      <span class="v">${valFn(it)}</span></li>`).join('')}</ol>`;
}

function clock(hod, color) {
  const max = Math.max(...hod), cx = 130, r0 = 46, r1 = 122;
  const bars = hod.map((v, h) => {
    const a = (h / 24) * Math.PI * 2 - Math.PI / 2, a2 = a + (Math.PI * 2 / 24) * 0.78;
    const r = r0 + (r1 - r0) * (v / max);
    const p = (ang, rad) => `${(cx + Math.cos(ang) * rad).toFixed(1)},${(cx + Math.sin(ang) * rad).toFixed(1)}`;
    return `<path d="M${p(a, r0)} L${p(a, r)} A${r},${r} 0 0 1 ${p(a2, r)} L${p(a2, r0)} A${r0},${r0} 0 0 0 ${p(a, r0)}Z" fill="${color}" opacity="${(0.35 + 0.65 * v / max).toFixed(2)}"/>`;
  }).join('');
  const lab = [[0,'12a'],[6,'6a'],[12,'12p'],[18,'6p']].map(([h, t]) => {
    const a = (h / 24) * Math.PI * 2 - Math.PI / 2;
    return `<text x="${cx + Math.cos(a) * 30}" y="${cx + Math.sin(a) * 30 + 4}" fill="currentColor" opacity=".6" font-size="11" font-weight="700" text-anchor="middle">${t}</text>`;
  }).join('');
  return `<svg viewBox="0 0 260 260" width="100%" style="max-width:270px;margin:16px auto 0">${bars}${lab}</svg>`;
}

function spark(months, color) {
  const max = Math.max(...months, 1), w = 300, h = 90;
  return `<svg viewBox="0 0 ${w} ${h + 18}" width="100%" style="margin-top:18px">${months.map((v, i) => {
    const bh = Math.max(2, (v / max) * h), x = i * (w / 12) + 3;
    return `<rect x="${x}" y="${h - bh}" width="${w / 12 - 6}" height="${bh}" rx="4" fill="${color}" opacity="${v === max ? 1 : .55}"/>
      <text x="${x + (w / 12 - 6) / 2}" y="${h + 14}" font-size="9" font-weight="700" fill="currentColor" opacity=".6" text-anchor="middle">${MON[i][0]}</text>`;
  }).join('')}</svg>`;
}

export function build(D) {
  const G = D.categories.Gaming, W = D.categories.Watching, M = D.categories.Music, K = D.categories.Coding, S = D.categories.Social;
  const S_ = [];
  const slide = (bg, html, opts = {}) => S_.push({bg, html, ...opts});
  const days = h => (h / 24).toFixed(1);

  slide('radial-gradient(120% 80% at 20% 0%,#3b1d6e 0%,#0b0b12 60%)', `
    <div class="blob" style="width:260px;height:260px;background:var(--gaming);top:-60px;right:-80px"></div>
    <div class="blob" style="width:240px;height:240px;background:var(--music);bottom:40px;left:-90px"></div>
    <div class="kicker a">Time Tracker</div>
    <div class="grow"></div>
    <h1 class="a a2">Your<br>${D.year}<br>Wrapped</h1>
    <p class="sub a a3">${fmt(D.totalHours)} hours across ${D.activeDays} days. Let’s see where they went.</p>
    <div class="grow"></div>
    <div class="a a4"><span class="chip">Tap to start →</span></div>`, {label:'2026 Wrapped'});

  const tot = D.split.reduce((a, b) => a + b.hours, 0);
  slide('linear-gradient(160deg,#111827,#05050a)', `
    <div class="kicker a">Your year, by category</div>
    <h2 class="a a2" style="margin-top:12px">${D.split[1] ? `${esc(D.split[0].name)} and ${esc(D.split[1].name)} ran the show.` : `It was all ${esc(D.split[0].name)}.`}</h2>
    <p class="sub a a3">${D.split[1] ? `Together they took ${Math.round(100 * (D.split[0].hours + D.split[1].hours) / tot)}% of your tracked time.` : ''}</p>
    <div class="stack a a4">${D.split.map((s, i) => `<i style="width:${(100 * s.hours / tot).toFixed(2)}%;background:${col(s)};animation-delay:${.3 + i * .08}s"></i>`).join('')}</div>
    <div class="legend a a5">${D.split.slice(0, 8).map(s => `<div><i style="background:${col(s)}"></i>${esc(s.name)}<span>${fmtH(s.hours)}</span></div>`).join('')}</div>`, {label:'Overview'});

  slide('linear-gradient(180deg,#0a0f2c,#000)', `
    <div class="kicker a">Your rhythm</div>
    <h2 class="a a2" style="margin-top:12px">Peak hour: <span style="color:#9fb0ff">${hourStr(D.peakHour)}</span>.</h2>
    <p class="sub a a3">${D.peakHour < 4 || D.peakHour >= 22 ? 'Certified night owl. The world sleeps, you queue up.' : 'You hit your stride in the ' + (D.peakHour < 12 ? 'morning' : D.peakHour < 17 ? 'afternoon' : 'evening') + '.'}</p>
    <div class="a a4" style="color:#fff">${clock(D.hoursOfDay, '#9fb0ff')}</div>`, {label:'Overview'});

  if (G && G.top.length) {
    const g1 = G.top[0];
    slide('linear-gradient(170deg,#063d24,#000 75%)', `
      <div class="blob" style="width:300px;height:300px;background:var(--gaming);top:-120px;left:-80px;opacity:.35"></div>
      <div class="kicker a" style="color:var(--gaming)">${esc(G.displayName)}</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:var(--gaming)">${fmt(G.hours)}</div>
      <h2 class="a a3">hours gaming</h2>
      <p class="sub a a4">That’s ${days(G.hours)} full days, across ${G.gamesPlayed} different games.</p>
      <div class="grow"></div>`, {label:'Gaming', bar:'var(--gaming)'});
    slide('var(--gaming)', `
      <div class="kicker a">Your game of the year</div>
      <div class="grow"></div>
      <h1 class="pop" style="font-size:clamp(50px,15vw,80px)">${esc(g1.name)}</h1>
      <p class="sub a a3" style="font-size:22px;font-weight:800">${fmt(g1.hours)} hours.</p>
      <p class="sub a a4">${Math.round(100 * g1.hours / G.hours)}% of all your gaming. ${G.top[1] ? (g1.hours > 2 * G.top[1].hours ? 'Nothing else came close: #2 had ' : 'Runner-up: ' + esc(G.top[1].name) + ' with ') + fmt(G.top[1].hours) + 'h.' : 'The only game you played.'}</p>
      <div class="grow"></div>`, {label:'Gaming', dark:true});
    if (G.top.length > 1) slide('linear-gradient(180deg,#04160d,#000)', `
      <div class="kicker a" style="color:var(--gaming)">Top games</div>
      <h2 class="a a2" style="margin-top:12px">Your rotation.</h2>
      <div style="color:var(--gaming)">${rankList(G.top, it => fmtH(it.hours))}</div>`, {label:'Gaming'});
    const gm = G.gameOfMonth.filter(Boolean), gmSame = gm.every(m => m.name === g1.name);
    if (gm.length >= 3) slide('linear-gradient(180deg,#0b2b1b,#000)', `
      <div class="kicker a" style="color:var(--gaming)">Game of the month</div>
      <h2 class="a a2" style="margin-top:12px">${gmSame ? `One game, ${gm.length} months.` : `${new Set(gm.map(m => m.name)).size} different favourites.`}</h2>
      <div class="months a a3">${G.gameOfMonth.map((m, i) => m ? `<div style="${m.name === g1.name ? 'background:rgba(46,255,137,.18)' : ''}"><b>${MON[i]}</b><span>${esc(m.name)}</span><em>${fmtH(m.hours)}</em></div>` : `<div style="opacity:.35"><b>${MON[i]}</b><span>—</span></div>`).join('')}</div>`, {label:'Gaming'});
    if (G.longest) slide('linear-gradient(200deg,#000,#073a22)', `
      <div class="kicker a" style="color:var(--gaming)">Longest session</div>
      <div class="grow"></div>
      <div class="huge a a2">${G.longest.hours}h</div>
      <h2 class="a a3">of ${esc(G.longest.name)}, no break.</h2>
      <p class="sub a a4">${dateStr(G.longest.date)}, starting around ${hourStr(G.longest.startHour)}.</p>
      <div class="grow"></div>`, {label:'Gaming'});
  }

  if (W) {
    const wv = W.topVideos || [];
    slide('linear-gradient(170deg,#3d3a00,#000 75%)', `
      <div class="kicker a" style="color:var(--watching)">${esc(W.displayName)}</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:var(--watching)">${fmt(W.hours)}</div>
      <h2 class="a a3">hours watched</h2>
      <p class="sub a a4">${fmt(W.afterMidnightHours)} of them after midnight.</p>
      <div class="grow"></div>
      <div class="a a5" style="color:var(--watching)">${rankList(W.platforms.map(p => ({...p})), it => fmtH(it.hours))}</div>`, {label:'Watching'});
    if (W.topShows.length) slide('var(--watching)', `
      <div class="kicker a">Your show of the year</div>
      <div class="grow"></div>
      <h1 class="pop" style="font-size:clamp(46px,14vw,76px)">${esc(W.topShows[0].name)}</h1>
      <p class="sub a a3" style="font-size:22px;font-weight:800">${fmtH(W.topShows[0].hours)} watched.</p>
      <div class="grow"></div>
      <div class="a a4" style="font-weight:800;opacity:.8;margin-bottom:-8px">Also on your list</div>
      ${rankList(W.topShows.slice(1), it => fmtH(it.hours))}`, {label:'Watching', dark:true});
    if (wv.length) slide('linear-gradient(180deg,#1c1a00,#000)', `
      <div class="kicker a" style="color:var(--watching)">YouTube</div>
      <h2 class="a a2" style="margin-top:12px">${fmt(W.videosWatched)} videos.<br>These stuck around.</h2>
      <div style="color:var(--watching)">${rankList(wv, it => fmtH(it.hours))}</div>`, {label:'Watching'});
  }

  if (M && M.topSongs.length) {
    const s1 = M.topSongs[0];
    slide('linear-gradient(170deg,#4a0a2a,#000 80%)', `
      <div class="kicker a" style="color:var(--music)">${esc(M.displayName)}</div>
      <h2 class="a a2" style="margin-top:12px">Your song of the year</h2>
      <div class="vinyl a a3"></div>
      <div class="grow"></div>
      <h1 class="pop" style="font-size:clamp(40px,12vw,62px)">${esc(s1.song)}</h1>
      <p class="sub a a4">${esc(s1.artist || '')}</p>
      <p class="sub a a5" style="font-weight:800;color:var(--music)">Played ${s1.plays} times.</p>`, {label:'Music'});
    slide('linear-gradient(180deg,#2a0618,#000)', `
      <div class="kicker a" style="color:var(--music)">Top songs</div>
      <h2 class="a a2" style="margin-top:12px">On repeat.</h2>
      <div style="color:var(--music)">${rankList(M.topSongs, it => it.plays + '×', it => it.artist)}</div>`, {label:'Music'});
    if (M.topArtists.length) slide('var(--music)', `
      <div class="kicker a">Top artist</div>
      <div class="grow"></div>
      <h1 class="pop">${esc(M.topArtists[0].name)}</h1>
      <p class="sub a a3" style="font-weight:800">${M.topArtists[0].plays} plays.</p>
      <div class="grow"></div>
      ${rankList(M.topArtists.slice(1), it => it.plays + '×')}`, {label:'Music'});
    if (M.slowedPct >= 5 || M.funkPct >= 5) slide('linear-gradient(160deg,#000,#3a0a24)', `
      <div class="kicker a" style="color:var(--music)">Your sound</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:var(--music)">${M.slowedPct}%</div>
      <h2 class="a a3">of your plays were slowed or reverbed.</h2>
      <p class="sub a a4">${M.funkPct}% were funk or montagem. ${fmt(M.uniqueSongs)} songs from ${fmt(M.uniqueArtists)} artists, but you knew what you liked.</p>
      <div class="grow"></div>`, {label:'Music'});
  }

  if (K) {
    slide('linear-gradient(170deg,#0d1a66,#000 80%)', `
      <div class="kicker a" style="color:#9fb0ff">${esc(K.displayName)}</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:#9fb0ff">${K.streak.days}</div>
      <h2 class="a a3">day coding streak</h2>
      <p class="sub a a4">${K.streak.end === D.range.to ? 'And it’s still going.' : 'Ended ' + dateStr(K.streak.end) + '.'} ${fmt(K.hours)} hours of coding this year.</p>
      <div class="grow"></div>
      <div class="a a5" style="color:#9fb0ff">${spark(K.months, '#9fb0ff')}</div>`, {label:'Coding'});
    if (K.projects.length) slide('linear-gradient(180deg,#070d33,#000)', `
      <div class="kicker a" style="color:#9fb0ff">Top projects</div>
      <h2 class="a a2" style="margin-top:12px">${esc(K.projects[0].name)} got the most love.</h2>
      <div style="color:#9fb0ff">${rankList(K.projects, it => fmtH(it.hours))}</div>
      ${K.tools[0] ? `<p class="small a a7" style="margin-top:16px">Built mostly in ${esc(K.tools[0].name)} (${fmtH(K.tools[0].hours)}).</p>` : ''}`, {label:'Coding'});
  }

  if (S && S.apps.length) {
    slide('linear-gradient(170deg,#1b1f66,#000 80%)', `
      <div class="kicker a" style="color:var(--social)">${esc(S.displayName)}</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:var(--social)">${fmt(S.hours)}h</div>
      <h2 class="a a3">hanging out</h2>
      <p class="sub a a4">${esc(S.apps[0].name)} took ${Math.round(100 * S.apps[0].hours / S.hours)}% of it.</p>
      <div class="grow"></div>
      ${S.servers[0] ? `<div class="a a5"><div class="kicker" style="color:var(--social)">Home server</div><h2 style="margin-top:6px">${esc(S.servers[0].name)}</h2></div>` : S.apps[1] ? `<div class="a a5" style="color:var(--social)">${rankList(S.apps, it => fmtH(it.hours))}</div>` : ''}
      ${S.dms[0] ? `<div class="a a6" style="margin-top:18px"><div class="kicker" style="color:var(--social)">Most-opened DM</div><h2 style="margin-top:6px">@${esc(S.dms[0].name)}</h2></div>` : ''}`, {label:'Social'});
  }

  for (const X of (D.custom || []).slice(0, 3)) {
    const c = X.color || '#fff', bm = X.months.indexOf(Math.max(...X.months));
    slide(`linear-gradient(170deg,${c}55,#000 75%)`, `
      <div class="kicker a" style="color:${c}">${esc(X.name)}</div>
      <div class="grow"></div>
      <div class="huge a a2" style="color:${c}">${fmt(X.hours)}</div>
      <h2 class="a a3">hours of ${esc(X.name)}</h2>
      <p class="sub a a4">${MON[bm][0] + MON[bm].slice(1).toLowerCase()} was your biggest month${X.streak?.days >= 3 ? `, and you kept it going ${X.streak.days} days in a row` : ''}.</p>
      <div class="a a5" style="color:${c}">${spark(X.months, c)}</div>
      ${X.apps.length > 1 ? `<div class="a a6" style="color:${c}">${rankList(X.apps.slice(0, 3), it => fmtH(it.hours))}</div>` : ''}
      <div class="grow"></div>`, {label: X.name});
  }

  const miss = D.notInWrapped || [];
  if (miss.length) slide('linear-gradient(170deg,#15151d,#000)', `
    <div class="kicker a">Not in your Wrapped</div>
    <h2 class="a a2" style="margin-top:12px">${miss.length === 5 ? 'No category cards this year.' : 'A few cards sat this one out.'}</h2>
    <div class="legend a a3" style="margin-top:22px">${miss.map(m => `<div><i style="background:${CK[m.name.toLowerCase()]}"></i>${esc(m.name)}<span>${m.why === 'category deleted' ? 'category deleted' : 'under 3h tracked'}</span></div>`).join('')}</div>
    ${miss.some(m => m.why === 'category deleted') ? '<p class="sub a a4" style="margin-top:22px">Restore a built-in category in Settings and its history comes back.</p>' : ''}`, {label:'Summary'});

  const tile = (bg, c, label, name, meta) => `<div style="background:${bg}"><b style="color:${c}">${label}</b><span>${esc(name)}</span><em>${meta}</em></div>`;
  const tiles = [
    G?.top?.[0] && tile('rgba(46,255,137,.14)', 'var(--gaming)', 'Game', G.top[0].name, fmtH(G.top[0].hours)),
    W?.topShows?.[0] ? tile('rgba(255,247,0,.12)', 'var(--watching)', 'Show', W.topShows[0].name, fmtH(W.topShows[0].hours))
      : W?.topVideos?.[0] && tile('rgba(255,247,0,.12)', 'var(--watching)', 'Video', W.topVideos[0].name, fmtH(W.topVideos[0].hours)),
    M?.topSongs?.[0] && tile('rgba(236,72,153,.15)', 'var(--music)', 'Song', M.topSongs[0].song, M.topSongs[0].plays + ' plays'),
    K?.projects?.[0] && tile('rgba(91,124,255,.16)', '#9fb0ff', 'Project', K.projects[0].name, fmtH(K.projects[0].hours)),
    D.custom?.[0] && tile(`${D.custom[0].color || '#fff'}26`, D.custom[0].color || '#fff', esc(D.custom[0].name), D.custom[0].apps[0]?.name || '', fmtH(D.custom[0].hours)),
    !(K?.projects?.[0]) && !D.custom?.[0] && D.split[0] && tile('rgba(255,255,255,.06)', '#fff', 'Top category', D.split[0].name, fmtH(D.split[0].hours)),
  ].filter(Boolean);
  slide('linear-gradient(170deg,#1a1030,#000)', `
    <div class="kicker a">${D.year} in one card</div>
    <div class="poster a a2">
      ${tiles.join('')}
      <div style="background:rgba(255,255,255,.06)"><b>Tracked</b><span>${fmt(D.totalHours)}h</span><em>${D.activeDays} days</em></div>
      <div style="background:rgba(255,255,255,.06)"><b>Peak hour</b><span>${hourStr(D.peakHour)}</span><em>${D.peakHour < 4 || D.peakHour >= 22 ? 'night owl' : D.peakHour < 12 ? 'early bird' : D.peakHour < 17 ? 'daytime' : 'evening'}</em></div>
    </div>
    <div class="grow"></div>
    <div class="a a3" style="display:flex;gap:10px;justify-content:center"><button class="btn" data-replay>↺ Replay</button></div>
    <p class="hint">Demo · sample year for a made-up user</p>`, {label:'Summary', dur:0});

  return S_;
}
