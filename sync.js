/* Zoebas Taakplanner -> club.basketball.nl (Foys API)
 *
 * Wordt geladen via de bookmarklet uit de taakplanner (Instellingen -> Koppeling basketball.nl),
 * terwijl je ingelogd bent op club.basketball.nl. Het script:
 *   1. leest de indeling uit Supabase (app_state),
 *   2. vergelijkt per thuiswedstrijd in een gepubliceerde week met de officials op basketball.nl,
 *   3. toont een droge run en schrijft pas na "Doorvoeren",
 *   4. controleert daarna opnieuw en legt het resultaat vast in sync_log.
 * Daarnaast: spelers/teamindeling uit basketball.nl lezen en bondsnummer + NBB-teams aanvullen,
 * het wedstrijdprogramma lezen (nieuw/verplaatst) met de minimale scheidsrechterseis per divisie,
 * en de scheidsrechterslicenties van de leden lezen.
 *
 * Het toegangstoken van de clubbeheer-sessie wordt alleen in het geheugen gebruikt: nooit gelogd of opgeslagen.
 * Hetzelfde geldt voor de sessie van de taakplanner: het script vraagt je in te loggen met het beheeraccount,
 * omdat de database alleen een ingelogde beheerder laat schrijven.
 */
(function (root) {
  'use strict';

  /* ===================== Configuratie ===================== */
  const CFG = {
    org: 'f7729ca8-4e22-4ae3-bede-6e36c2f507eb',
    api: 'https://api.foys.io',
    supabaseUrl: 'https://ezzynaqeplbxrdvebphx.supabase.co',
    supabaseKey: 'sb_publishable_kSW3nWA4nO2y2FlPY7Mupg_ZNqhQ-kT',
    pauseMs: 100,
  };
  // Taakplanner-slot -> officialRoleId op basketball.nl
  const ROLE_OF_SLOT = { scheidsrechter1: 25, scheidsrechter2: 25, jury1: 19, jury2: 20, jury3: 21 };
  const ROLE_NAME = { 25: 'Scheidsrechter club', 19: 'Scorer', 20: 'Timer', 21: 'Schotklok operator' };
  const SLOT_LABEL = { scheidsrechter1: 'Scheidsrechter 1', scheidsrechter2: 'Scheidsrechter 2', jury1: 'Scorer', jury2: 'Timer', jury3: 'Schotklok' };

  /* ===================== Pure hulpfuncties (ook getest in Node) ===================== */
  function norm(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function fullName(p) {
    if (!p) return '';
    const parts = [p.voornaam, p.tussenvoegsel, p.achternaam].map(x => String(x || '').trim()).filter(Boolean);
    return parts.length ? parts.join(' ') : String(p.name || '');
  }
  function memberName(m) {
    if (!m) return '';
    const parts = [m.firstName, m.nameInfix, m.lastName].map(x => String(x || '').trim()).filter(Boolean);
    return m.fullName || parts.join(' ');
  }
  function nameMatches(member, wanted) {
    const w = norm(wanted);
    if (!w) return false;
    if (norm(member.fullName) === w) return true;
    const parts = [member.firstName, member.nameInfix, member.lastName].map(x => String(x || '').trim()).filter(Boolean);
    return parts.length > 0 && norm(parts.join(' ')) === w;
  }
  function splitName(full) {
    full = String(full || '').trim().replace(/\s+/g, ' ');
    if (!full) return { voornaam: '', tussenvoegsel: '', achternaam: '' };
    const parts = full.split(' ');
    if (parts.length === 1) return { voornaam: parts[0], tussenvoegsel: '', achternaam: '' };
    const tuss = ['de', 'van', 'der', 'den', 'ten', 'ter', 'het', 'op', "'t", 'in', "'s"];
    const voornaam = parts.shift(); const tv = [];
    while (parts.length > 1 && tuss.includes(parts[0].toLowerCase())) tv.push(parts.shift());
    return { voornaam, tussenvoegsel: tv.join(' '), achternaam: parts.join(' ') };
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoLocal(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function mondayOf(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return isoLocal(d);
  }
  function uid() { return Math.random().toString(36).slice(2, 10); }
  function uuid() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16));
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function asItems(x) { return Array.isArray(x) ? x : (x && Array.isArray(x.items) ? x.items : []); }
  function bnOf(person) { return person && person.federationMembershipIdentifier ? String(person.federationMembershipIdentifier) : null; }
  function rowCurrent(row) {
    // Een rij zonder persoon is leeg, ook als hij (fout uit het verleden) op Planned staat
    if (!row || !row.person) return null;
    return { bn: bnOf(row.person), name: row.person.fullName || memberName(row.person) };
  }

  /* Wedstrijden die gesynct moeten worden: thuis, in een gekozen gepubliceerde week, (optioneel) niet verleden */
  function selectMatches(data, opts) {
    const weeks = new Set(opts.weeks || []);
    const today = opts.today;
    return (data.wedstrijden || [])
      .filter(m => !m.away && m.date && weeks.has(mondayOf(m.date)))
      .filter(m => opts.includePast || m.date >= today)
      .sort((a, b) => (a.date + ' ' + (a.time || '')).localeCompare(b.date + ' ' + (b.time || '')));
  }

  /* Gewenste slots voor \u00e9\u00e9n wedstrijd */
  function desiredSlots(match, indeling) {
    const asg = (indeling && indeling[match.id]) || {};
    const slots = ['scheidsrechter1', 'scheidsrechter2', 'jury1', 'jury2'];
    if (match.extra24 || asg.jury3) slots.push('jury3');
    return slots.map(slot => ({ slot, roleId: ROLE_OF_SLOT[slot], pid: asg[slot] || null }));
  }

  /* Persoon-index van de taakplanner (spelers + poule) */
  function buildPeople(data) {
    const byId = {};
    (data.spelers || []).forEach(p => { byId[p.id] = p; });
    (data.poule || []).forEach(p => { if (!byId[p.id]) byId[p.id] = p; });
    const knownBns = new Set(); const knownNames = new Set();
    Object.values(byId).forEach(p => { if (p.nbbId) knownBns.add(String(p.nbbId)); const n = norm(fullName(p)); if (n) knownNames.add(n); });
    return { byId, knownBns, knownNames };
  }

  /* Plan voor \u00e9\u00e9n wedstrijd: per rol de gewenste personen tegen de bestaande rijen leggen.
     slots: [{slot, roleId, pid, name, bn, unresolved, warn}]
     rows: Foys match-official rijen
     ctx: { allowClear, syncFilled:Set('rowId|bn'), people } */
  function planMatch(slots, rows, ctx) {
    const ops = []; const warnings = [];
    const roleIds = [...new Set(slots.map(s => s.roleId))];
    roleIds.forEach(roleId => {
      const D = slots.filter(s => s.roleId === roleId);
      let R = rows.filter(r => Number(r.officialRoleId) === roleId).slice().sort((a, b) => a.id - b.id);
      if (!R.length) {
        if (D.some(d => d.pid)) D.filter(d => d.pid).forEach(d => ops.push({ type: 'overslaan', slot: d.slot, roleId, row: null, want: d, cur: null, warn: 'Rol ' + ROLE_NAME[roleId] + ' ontbreekt bij deze wedstrijd op basketball.nl' }));
        else D.forEach(d => ops.push({ type: 'gelijk', slot: d.slot, roleId, row: null, want: d, cur: null, note: 'rol niet aanwezig, niets ingedeeld' }));
        return;
      }
      const take = row => { R = R.filter(r => r !== row); return row; };
      const pending = [];
      // 1. Al goed (zelfde bondsnummer)
      D.forEach(d => {
        if (d.pid && d.bn) {
          const row = R.find(r => { const c = rowCurrent(r); return c && c.bn === d.bn; });
          if (row) { take(row); ops.push({ type: 'gelijk', slot: d.slot, roleId, row, want: d, cur: rowCurrent(row) }); return; }
        }
        pending.push(d);
      });
      // 2. Bondsnummer onbekend maar de naam staat er al
      const pending2 = [];
      pending.forEach(d => {
        if (d.pid && !d.bn) {
          const row = R.find(r => { const c = rowCurrent(r); return c && norm(c.name) === norm(d.name); });
          if (row) { take(row); ops.push({ type: 'gelijk', slot: d.slot, roleId, row, want: d, cur: rowCurrent(row), warn: d.warn || 'bondsnummer onbekend; naam staat er al' }); return; }
        }
        pending2.push(d);
      });
      const canTouch = (row, cur) => {
        if (ctx.syncFilled && ctx.syncFilled.has(row.id + '|' + cur.bn)) return true;
        if (cur.bn && ctx.people.knownBns.has(cur.bn)) return true;
        return ctx.people.knownNames.has(norm(cur.name));
      };
      // 3. Toevoegen / vervangen
      const emptyFirst = () => { const e = R.find(r => !rowCurrent(r)); return e || R[0]; };
      pending2.filter(d => d.pid && d.bn).forEach(d => {
        const row = emptyFirst();
        if (!row) { ops.push({ type: 'overslaan', slot: d.slot, roleId, row: null, want: d, cur: null, warn: 'geen vrije rij ' + ROLE_NAME[roleId] + ' op basketball.nl' }); return; }
        take(row); const cur = rowCurrent(row);
        if (!cur) ops.push({ type: 'toevoegen', slot: d.slot, roleId, row, want: d, cur: null, warn: d.warn });
        else if (canTouch(row, cur)) ops.push({ type: 'vervangen', slot: d.slot, roleId, row, want: d, cur, warn: d.warn });
        else ops.push({ type: 'overslaan', slot: d.slot, roleId, row, want: d, cur, warn: 'huidige persoon is niet door de taakplanner gezet \u2014 handmatig controleren' });
      });
      // 4. Persoon niet te koppelen aan een bondsnummer -> melden, niets schrijven
      pending2.filter(d => d.pid && !d.bn).forEach(d => {
        const row = R.find(r => rowCurrent(r)) || R[0] || null;
        if (row) take(row);
        ops.push({ type: 'overslaan', slot: d.slot, roleId, row, want: d, cur: rowCurrent(row), warn: d.warn || 'bondsnummer onbekend' });
      });
      // 5. Leeg in de planner
      const emptySlots = pending2.filter(d => !d.pid);
      R.slice().forEach(row => {
        const d = emptySlots.shift() || { slot: null, roleId, pid: null };
        take(row); const cur = rowCurrent(row);
        if (!cur) { ops.push({ type: 'gelijk', slot: d.slot, roleId, row, want: d, cur: null }); return; }
        if (!canTouch(row, cur)) { ops.push({ type: 'overslaan', slot: d.slot, roleId, row, want: d, cur, warn: 'leeg in planner, maar huidige persoon is niet door de taakplanner gezet' }); return; }
        if (!ctx.allowClear) { ops.push({ type: 'overslaan', slot: d.slot, roleId, row, want: d, cur, warn: 'leeg in planner \u2014 leegmaken staat uit' }); return; }
        ops.push({ type: 'leegmaken', slot: d.slot, roleId, row, want: d, cur });
      });
      emptySlots.forEach(d => ops.push({ type: 'gelijk', slot: d.slot, roleId, row: null, want: d, cur: null, note: 'geen rij, niets ingedeeld' }));
    });
    const order = { scheidsrechter1: 1, scheidsrechter2: 2, jury1: 3, jury2: 4, jury3: 5 };
    ops.sort((a, b) => (order[a.slot] || 9) - (order[b.slot] || 9));
    return { ops, warnings };
  }

  // Alle rijen dezelfde sleutels geven (ontbrekend of undefined -> null), voor een bulk-insert in PostgREST
  function uniformRows(rows) {
    const keys = [];
    rows.forEach(r => Object.keys(r).forEach(k => { if (!keys.includes(k)) keys.push(k); }));
    return rows.map(r => { const o = {}; keys.forEach(k => { o[k] = r[k] === undefined ? null : r[k]; }); return o; });
  }

  function putBody(row, matchId, bn) {
    const clear = !bn;
    return {
      status: clear ? 'Draft' : 'Planned',
      assignedBy: 'Club',
      note: row.note == null ? null : row.note,
      officialRoleId: row.officialRoleId,
      officialRoleName: row.officialRoleName || ROLE_NAME[row.officialRoleId] || null,
      absenceReasonId: null, absenceReason: null, absenceReasonDescription: null,
      personId: null, person: null,
      id: row.id,
      federationMembershipIdentifier: clear ? null : String(bn),
      matchId: Number(matchId),
    };
  }

  /* Spelersimport: NBB-teamleden tegen de spelers leggen. Alleen nbbId en nbbTeams veranderen. */
  function planPlayerImport(spelers, members) {
    // members: [{bn, fullName, firstName?, nameInfix?, lastName?, teams:[..]}]
    const byBn = {}; const byName = {};
    spelers.forEach(p => {
      if (p.nbbId) byBn[String(p.nbbId)] = p;
      const n = norm(fullName(p)); if (n) (byName[n] = byName[n] || []).push(p);
    });
    const assigned = {}; // spelerId -> member
    const nieuw = []; const dubbel = []; const conflict = [];
    members.forEach(m => {
      let p = byBn[m.bn];
      if (!p) {
        const c = (byName[norm(m.fullName)] || []).filter(x => !x.nbbId || String(x.nbbId) === m.bn);
        if (c.length > 1) { dubbel.push({ member: m, kandidaten: c.map(x => x.id) }); return; }
        if (c.length === 1) p = c[0];
      }
      if (!p) { nieuw.push(m); return; }
      if (assigned[p.id] && assigned[p.id].bn !== m.bn) { conflict.push({ member: m, speler: p.id, ander: assigned[p.id].bn }); return; }
      assigned[p.id] = m;
    });
    const sortU = a => [...new Set(a)].sort((x, y) => x.localeCompare(y));
    const patch = {}; const changes = [];
    spelers.forEach(p => {
      const m = assigned[p.id];
      const curTeams = sortU(p.nbbTeams || []);
      if (m) {
        const newTeams = sortU(m.teams);
        const idChanged = String(p.nbbId || '') !== m.bn;
        const teamsChanged = JSON.stringify(curTeams) !== JSON.stringify(newTeams);
        if (idChanged || teamsChanged) {
          patch[p.id] = { nbbId: m.bn, nbbTeams: newTeams };
          changes.push({ id: p.id, naam: fullName(p), bn: m.bn, nieuwBn: idChanged, van: curTeams, naar: newTeams });
        }
      } else if (curTeams.length) {
        patch[p.id] = { nbbTeams: [] };
        changes.push({ id: p.id, naam: fullName(p), bn: p.nbbId || '', nieuwBn: false, van: curTeams, naar: [] });
      }
    });
    // Spelers in de taakplanner die in geen enkel NBB-team (meer) voorkomen. Inactieven en twijfelgevallen tellen niet mee.
    const twijfel = new Set(dubbel.flatMap(x => x.kandidaten).concat(conflict.map(x => x.speler)));
    const ontbreekt = spelers.filter(p => !assigned[p.id] && p.status !== 'inactive' && !twijfel.has(p.id))
      .map(p => ({ id: p.id, naam: fullName(p), team: p.team || '', bn: p.nbbId ? String(p.nbbId) : '' }));
    return { patch, changes, nieuw, dubbel, conflict, ontbreekt };
  }

  /* Taken per speler tellen: totaal en vanaf vandaag (alleen thuiswedstrijden met indeling). */
  function countTasks(wedstrijden, indeling, today) {
    const datum = {}; (wedstrijden || []).forEach(w => { datum[w.id] = w.date || ''; });
    const n = {};
    Object.keys(indeling || {}).forEach(mid => {
      const asg = indeling[mid];
      if (!asg || typeof asg !== 'object' || !(mid in datum)) return;
      Object.values(asg).forEach(pid => {
        if (!pid || typeof pid !== 'string') return;
        const c = n[pid] || (n[pid] = { totaal: 0, komend: 0 });
        c.totaal++;
        if (datum[mid] >= today) c.komend++;
      });
    });
    return n;
  }

  /* Spelers verwijderen uit de taakplanner en hun taken leegmaken (zelfde effect als deletePlayer in index.html).
     Spelers in de poule worden overgeslagen. Geeft nieuwe spelers/indeling/tellingen terug, plus een backup. */
  function planRemovePlayers(data, ids) {
    const poule = new Set((data.poule || []).map(x => x.id));
    const weg = new Set(ids.filter(id => !poule.has(id)));
    const overgeslagen = ids.filter(id => poule.has(id));
    const backup = { spelers: [], taken: [] };
    const indeling = {};
    Object.keys(data.indeling || {}).forEach(mid => {
      const asg = data.indeling[mid];
      if (!asg || typeof asg !== 'object') { indeling[mid] = asg; return; }
      const n = {};
      Object.keys(asg).forEach(k => { if (weg.has(asg[k])) backup.taken.push({ match_id: mid, rol: k, speler: asg[k] }); else n[k] = asg[k]; });
      indeling[mid] = n;
    });
    const spelers = (data.spelers || []).filter(p => { if (weg.has(p.id)) { backup.spelers.push(p); return false; } return true; });
    const tellingen = Object.assign({}, data.tellingen || {}); weg.forEach(id => { delete tellingen[id]; });
    return { spelers, indeling, tellingen, backup, verwijderd: backup.spelers.length, taken: backup.taken.length, overgeslagen };
  }

  function newSpelerFromMember(m) {
    const sp = (m.firstName || m.lastName)
      ? { voornaam: m.firstName || '', tussenvoegsel: m.nameInfix || '', achternaam: m.lastName || '' }
      : splitName(m.fullName);
    const o = { id: uid(), voornaam: sp.voornaam, tussenvoegsel: sp.tussenvoegsel, achternaam: sp.achternaam,
      team: '', teams: [], role: '', license: '', status: 'available', reason: '', nbbId: m.bn, nbbTeams: [...new Set(m.teams)].sort() };
    // Team(s) in de taakplanner meteen gelijk aan basketball.nl; rol blijft leeg (zelf kiezen).
    o.teams = o.nbbTeams.slice(); o.team = o.teams[0] || '';
    o.name = fullName(o);
    return o;
  }

  /* ---------- Wedstrijdimport ---------- */
  /* Minimale eisen per competitie (NBB-tabel "Eisen scheidsrechters per competitie").
     [eis scheidsrechter 1, eis scheidsrechter 2]; 'NBB' = de bond stelt aan; '' = vereniging (geen diploma vereist). */
  const EIS = { BS3: ['BS3', 'BS3'], BS2: ['BS2', 'BS2'], MIX: ['BS3', 'BS2'], NBB: 'NBB', VER: ['', ''] };
  const EISEN = {
    // sleutel: leeftijdsgroep + geslacht (X = gemengd); per divisie: E(redivisie), P(romotie), 1, 2, 3, 4, 5
    SEM: { E: 'NBB', P: 'NBB', 1: 'NBB', 2: 'NBB', 3: 'MIX', 4: 'BS2', 5: 'VER' },
    SEV: { E: 'NBB', P: 'NBB', 1: 'NBB', 2: 'BS3', 3: 'MIX', 4: 'BS2', 5: 'VER' },
    U22M: { E: 'NBB', 1: 'BS3', 2: 'BS2', 3: 'VER', 4: 'VER' },
    U22V: { E: 'NBB', 1: 'BS3', 2: 'BS2', 3: 'VER', 4: 'VER' },
    U18M: { E: 'NBB', 1: 'NBB', 2: 'BS2', 3: 'VER', 4: 'VER' },
    U18V: { E: 'NBB', 1: 'BS3', 2: 'BS2', 3: 'VER', 4: 'VER' },
    U16M: { E: 'NBB', 1: 'BS3', 2: 'BS2', 3: 'VER', 4: 'VER', 5: 'VER' },
    U16V: { E: 'NBB', 1: 'BS3', 2: 'BS2', 3: 'VER', 4: 'VER', 5: 'VER' },
    U14M: { E: 'NBB', 1: 'MIX', 2: 'BS2', 3: 'VER', 4: 'VER', 5: 'VER' },
    U14V: { E: 'BS3', 1: 'MIX', 2: 'BS2', 3: 'VER', 4: 'VER', 5: 'VER' },
    U12: { E: 'MIX', 1: 'MIX', 2: 'VER', 3: 'VER', 4: 'VER', 5: 'VER' },
    U10: { 2: 'VER', 3: 'VER', 4: 'VER', 5: 'VER' },
  };
  /* Competitienaam -> { label, eis:[sr1,sr2]|null, nbb, klok, onbekend } */
  function levelReq(compName) {
    const n = String(compName || '');
    const g = /vrouwen/i.test(n) ? 'V' : /gemengd/i.test(n) ? 'X' : /mannen/i.test(n) ? 'M' : '';
    const u = n.match(/\bU\s?(\d{1,2})\b/i); const age = u ? Number(u[1]) : 0;
    const sen = /senioren/i.test(n);
    const dm = n.match(/\b([1-5])e\s+divisie/i);
    const div = /eredivisie/i.test(n) ? 'E' : /promotiedivisie/i.test(n) ? 'P' : dm ? dm[1] : '';
    const groep = sen ? 'SE' : age >= 20 ? 'U22' : age >= 18 ? 'U18' : age >= 16 ? 'U16' : age >= 14 ? 'U14' : age >= 12 ? 'U12' : age ? 'U10' : '';
    const key = groep === 'U12' || groep === 'U10' ? groep : groep + (g === 'X' ? 'M' : g);
    const code = EISEN[key] && EISEN[key][div];
    const divLabel = div === 'E' ? 'eredivisie' : div === 'P' ? 'promotiedivisie' : div ? div + 'e divisie' : '';
    const label = [sen ? (g || '') + 'SE' : age ? (g || '') + age : '', divLabel].filter(Boolean).join(' ') || n;
    if (!code) return { label, eis: null, nbb: false, klok: false, onbekend: true };
    // Schotklok: landelijke competities (behalve U10/8) en senioren 2e en 3e divisie
    const klok = ['E', 'P', '1'].includes(div) || (sen && ['2', '3'].includes(div));
    return { label, eis: code === 'NBB' ? null : EIS[code], nbb: code === 'NBB', klok, onbekend: false };
  }
  function eisLabel(lv) {
    if (lv.onbekend) return 'niveau onbekend';
    const t = lv.nbb ? 'bondsscheidsrechters' : !lv.eis[0] ? 'vereniging' : lv.eis[0] === lv.eis[1] ? '2x ' + lv.eis[0] : lv.eis.join(' + ');
    return t + (lv.klok ? ' + schotklok' : '');
  }
  const LIC = { Beginner: 1, Gevorderd: 2, Ervaren: 3, BS2: 4, BS3: 5 };
  const licRank = l => LIC[l] || 0;
  const cleanTeam = s => String(s || '').replace(/\s*\*+\s*$/, '').trim();
  const teamKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  /* Foys-wedstrijd -> taakplannervorm */
  function fromFoys(m, compById) {
    const name = (o, t) => cleanTeam([o && o.name, t && t.name].filter(Boolean).join(' - '));
    const time = String(m.startTime || '').slice(0, 5);
    return { nbbId: String(m.id), date: String(m.date || '').slice(0, 10), time: time === '00:00' ? '' : time,
      homeTeam: name(m.homeOrganisation, m.homeTeam), awayTeam: name(m.awayOrganisation, m.awayTeam),
      away: String(m.homeOrganisation && m.homeOrganisation.id || '').toLowerCase() !== CFG.org, status: m.status,
      niveau: levelReq(compById[m.competitionId]) };
  }
  /* Minimale eis toepassen op een wedstrijd: alleen verhogen, nooit een hogere handmatige eis verlagen of de schotklok weghalen.
     Uitwedstrijden krijgen niets. Geeft een nieuw object plus de lijst van wijzigingen. */
  function applyLevel(match, lv) {
    const out = Object.assign({}, match); const diff = [];
    if (out.away) return { out, diff };
    if (lv.eis) {
      const ref = Object.assign({}, out.refLic || {}); let raised = false;
      ['scheidsrechter1', 'scheidsrechter2'].forEach((k, i) => { if (licRank(lv.eis[i]) > licRank(ref[k])) { ref[k] = lv.eis[i]; raised = true; } });
      if (raised) { out.refLic = ref; diff.push('eis ' + eisLabel({ eis: lv.eis })); }
    }
    if (lv.klok && !out.extra24) { out.extra24 = true; diff.push('schotklok'); }
    return { out, diff };
  }
  /* Programma van basketball.nl tegen de taakplanner leggen, op NBB-wedstrijdnummer.
     Bestaande wedstrijden houden hun id (en dus hun indeling). Er wordt nooit iets verwijderd. */
  function planMatchImport(data, foysMatches, competitions, today) {
    const compById = {}; (competitions || []).forEach(c => { compById[c.id] = c.name; });
    const byNbb = {}; (data.wedstrijden || []).forEach(w => { if (w.nbbId) byNbb[String(w.nbbId)] = w; });
    const res = { nieuw: [], gewijzigd: [], gelijk: 0, zonderTijd: [], nietGepland: [], verdwenen: [] };
    const seen = new Set();
    (foysMatches || []).forEach(raw => {
      const f = fromFoys(raw, compById);
      if (seen.has(f.nbbId)) return;
      seen.add(f.nbbId);
      const cur = byNbb[f.nbbId];
      const taken = cur ? Object.values((data.indeling || {})[cur.id] || {}).filter(Boolean).length : 0;
      if (f.status !== 'Planned') { res.nietGepland.push({ f, cur, taken }); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date) || !f.time) { res.zonderTijd.push({ f, cur, taken }); return; }
      if (!cur) {
        const base = { id: '', away: f.away, date: f.date, time: f.time, nbbId: f.nbbId, homeTeam: f.homeTeam, awayTeam: f.awayTeam };
        res.nieuw.push({ f, wed: applyLevel(base, f.niveau).out });
        return;
      }
      const upd = Object.assign({}, cur); const diff = [];
      if (cur.date !== f.date || cur.time !== f.time) { diff.push(cur.date + ' ' + (cur.time || '?') + ' \u2192 ' + f.date + ' ' + f.time); upd.date = f.date; upd.time = f.time; }
      if (!!cur.away !== f.away) { diff.push(f.away ? 'thuis \u2192 uit' : 'uit \u2192 thuis'); upd.away = f.away; }
      ['homeTeam', 'awayTeam'].forEach(k => { if (teamKey(cur[k]) !== teamKey(f[k])) { diff.push(cur[k] + ' \u2192 ' + f[k]); upd[k] = f[k]; } });
      const lv = applyLevel(upd, f.niveau);
      const all = diff.concat(lv.diff);
      if (all.length) res.gewijzigd.push({ f, cur, wed: lv.out, diff: all, taken }); else res.gelijk++;
    });
    // Komende wedstrijden in de planner die niet meer in het programma staan (vandaag telt niet mee: die kan al gespeeld zijn)
    res.verdwenen = (data.wedstrijden || []).filter(w => w.nbbId && w.date > today && !seen.has(String(w.nbbId)))
      .map(w => ({ cur: w, taken: Object.values((data.indeling || {})[w.id] || {}).filter(Boolean).length }));
    return res;
  }
  /* Gekozen wijzigingen toepassen; geeft de nieuwe wedstrijdenlijst terug. */
  function mergeMatches(wedstrijden, plan, chosen) {
    const ids = new Set(wedstrijden.map(w => w.id));
    const freshId = () => { let i; do { i = uid(); } while (ids.has(i)); ids.add(i); return i; };
    const upd = {}; plan.gewijzigd.filter(x => chosen.has(x.f.nbbId)).forEach(x => { upd[x.cur.id] = x.wed; });
    return wedstrijden.map(w => upd[w.id] || w)
      .concat(plan.nieuw.filter(x => chosen.has(x.f.nbbId)).map(x => Object.assign({}, x.wed, { id: freshId() })));
  }

  /* ---------- Licenties ---------- */
  /* Kwalificatie op basketball.nl -> licentie in de taakplanner. Rolstoel, 3x3, trainers en spelregelbewijs tellen niet. */
  function licenseFromTag(name) {
    const v = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (/rolstoel|3x3/.test(v)) return '';
    // Basketball.nl schrijft het wisselend: "Basketbalscheidsrechter 2", "Basketbal Scheidsrechter 3 - Diploma", "Basketball Scheidsrechter 3 - In Opleiding"
    const m = v.match(/^basketball? ?scheidsrechter ([2-5])\b/) || v.match(/^scheidsrechterlicentie ([3-5])\b/) || v.match(/^buitenlands scheidsrechters?diploma niveau ([2-5])\b/);
    if (m) return m[1] === '2' ? 'BS2' : 'BS3';
    if (/^scheidsrechter [ed]-diploma$/.test(v)) return 'BS3';
    if (v === 'scheidsrechter f-diploma') return 'BS2';
    return '';
  }
  /* Leden van basketball.nl tegen de spelers leggen, op bondsnummer en anders op een unieke exacte naam.
     Alleen verhogen: een hogere licentie in de taakplanner blijft staan en wordt gemeld. */
  function planLicenses(spelers, people, today) {
    const byBn = {}; const byName = {};
    people.forEach(m => {
      const geldig = (m.federationPersonTags || []).filter(t => (!t.start || String(t.start).slice(0, 10) <= today) && (!t.cancellation || String(t.cancellation).slice(0, 10) > today))
        .map(t => ({ naam: t.name, lic: licenseFromTag(t.name) })).filter(t => t.lic);
      const best = geldig.slice().sort((a, b) => licRank(b.lic) - licRank(a.lic))[0];
      const o = { naam: m.fullName, lic: best ? best.lic : '', diplomas: [...new Set(geldig.map(t => t.naam))] };
      if (m.federationMembershipIdentifier) byBn[String(m.federationMembershipIdentifier)] = o;
      const n = norm(m.fullName); (byName[n] = byName[n] || []).push(o);
    });
    const res = { wijzigen: [], hoger: [], nietGevonden: [], gelijk: 0 };
    spelers.forEach(p => {
      const nm = byName[norm(fullName(p))] || [];
      const m = p.nbbId ? byBn[String(p.nbbId)] : nm.length === 1 ? nm[0] : null;
      const row = { id: p.id, naam: fullName(p), team: p.team || '', nu: p.license || '' };
      if (!m) { if (p.status !== 'inactive') res.nietGevonden.push(row); return; }
      row.wordt = m.lic; row.diplomas = m.diplomas;
      if (licRank(m.lic) > licRank(p.license)) res.wijzigen.push(row);
      else if (licRank(p.license) >= 4 && licRank(p.license) > licRank(m.lic)) res.hoger.push(row);
      else res.gelijk++;
    });
    const s = (a, b) => a.naam.localeCompare(b.naam); res.wijzigen.sort(s); res.hoger.sort(s); res.nietGevonden.sort(s);
    return res;
  }
  function mergeLicenses(spelers, plan, chosen) {
    const lic = {}; plan.wijzigen.filter(x => chosen.has(x.id)).forEach(x => { lic[x.id] = x.wordt; });
    return spelers.map(p => lic[p.id] ? Object.assign({}, p, { license: lic[p.id] }) : p);
  }

  const Core = { CFG, ROLE_OF_SLOT, ROLE_NAME, SLOT_LABEL, norm, fullName, nameMatches, splitName, mondayOf, isoLocal,
    selectMatches, desiredSlots, buildPeople, planMatch, putBody, uniformRows, planPlayerImport, countTasks, planRemovePlayers, newSpelerFromMember, rowCurrent, asItems,
    levelReq, eisLabel, planMatchImport, mergeMatches, licenseFromTag, planLicenses, mergeLicenses };

  if (typeof module !== 'undefined' && module.exports) { module.exports = Core; return; }

  /* ===================== Browser: API-lagen ===================== */
  /* Token: de clubbeheer-app houdt de Bearer-JWT alleen in het geheugen. Daarom tappen we de
     Authorization-header af van de eigen requests van de app (fetch en XMLHttpRequest) en lokken we
     zo nodig een SPA-navigatie uit (menu-item "Wedstrijden") zodat er een API-call langskomt.
     Het token blijft in deze closure: nooit loggen, tonen of opslaan. */
  const JWT_RE = /^Bearer\s+(eyJ[\w-]+\.[\w-]+\.[\w-]+)\s*$/i;
  const origFetch = root.fetch.bind(root);
  let TOKEN = null;
  let host = null;
  const waiters = [];
  let tokenStatus = () => {};
  function jwtExp(t) {
    try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp || 0; } catch (e) { return 0; }
  }
  function tokenValid(t) { if (!t) return false; const e = jwtExp(t); return !e || e > Date.now() / 1000 + 30; }
  function offer(value) {
    const m = typeof value === 'string' && value.match(JWT_RE);
    if (!m || !tokenValid(m[1])) return;
    const isNew = m[1] !== TOKEN;
    TOKEN = m[1];
    if (isNew) tokenStatus(true);
    waiters.splice(0).forEach(f => f(TOKEN));
  }
  function headerFrom(h) {
    if (!h) return null;
    try {
      if (typeof Headers !== 'undefined' && h instanceof Headers) return h.get('Authorization');
      if (Array.isArray(h)) { const p = h.find(x => String(x[0]).toLowerCase() === 'authorization'); return p ? p[1] : null; }
      for (const k in h) if (k.toLowerCase() === 'authorization') return h[k];
    } catch (e) { /* */ }
    return null;
  }
  function installTap() {
    if (root.__zoebasTap) return;
    root.__zoebasTap = true;
    root.fetch = function (input, init) {
      try {
        offer(headerFrom(init && init.headers));
        if (input && typeof input === 'object' && input.headers) offer(headerFrom(input.headers));
      } catch (e) { /* */ }
      return origFetch.apply(this, arguments);
    };
    const proto = root.XMLHttpRequest && root.XMLHttpRequest.prototype;
    if (proto && proto.setRequestHeader) {
      const orig = proto.setRequestHeader;
      proto.setRequestHeader = function (name, value) {
        try { if (String(name).toLowerCase() === 'authorization') offer(value); } catch (e) { /* */ }
        return orig.apply(this, arguments);
      };
    }
  }
  // Kandidaten om een SPA-navigatie mee uit te lokken, in volgorde van voorkeur
  function navCandidates() {
    const els = [...document.querySelectorAll('a,button,[role=menuitem],[role=link],[routerlink]')]
      .filter(el => !(host && host.contains && host.contains(el)));
    const byText = t => els.find(el => (el.textContent || '').trim().toLowerCase() === t);
    const byHref = re => els.find(el => re.test(el.getAttribute('href') || el.getAttribute('routerlink') || ''));
    return [byText('wedstrijden'), byHref(/\/spas\/competition\/club\/matches/), byText('teams'), byText('dashboard')]
      .filter((el, i, a) => el && a.indexOf(el) === i);
  }
  let pending = null;
  function ensureToken(timeoutMs) {
    if (tokenValid(TOKEN)) return Promise.resolve(TOKEN);
    TOKEN = null;
    if (pending) return pending;
    pending = new Promise((resolve, reject) => {
      let recent = 0;
      try { recent = Number(root.sessionStorage.getItem('zoebasSyncNav') || 0); } catch (e) { /* */ }
      const mayClick = Date.now() - recent > 60000;
      const cands = mayClick ? navCandidates() : []; let i = 0;
      const poke = () => {
        const el = cands[i++];
        if (el) { tokenStatus('Sessie ophalen via het menu\u2026'); try { root.sessionStorage.setItem('zoebasSyncNav', String(Date.now())); } catch (e) { /* */ } try { el.click(); } catch (e) { /* */ } }
        else tokenStatus('Klik in clubbeheer op een menu-item (bijv. Wedstrijden) om de sessie op te halen\u2026');
      };
      const ok = t => { clearInterval(iv); clearTimeout(to); pending = null; resolve(t); };
      waiters.push(ok);
      poke();
      const iv = setInterval(poke, 4000);
      const to = setTimeout(() => {
        clearInterval(iv); const k = waiters.indexOf(ok); if (k >= 0) waiters.splice(k, 1); pending = null;
        tokenStatus(false);
        reject(new Error('Geen clubbeheer-sessie opgevangen. Ben je ingelogd? Klik op een menu-item in clubbeheer en probeer het opnieuw.'));
      }, timeoutMs || 20000);
    });
    return pending;
  }

  async function foys(method, path, body, retried) {
    const token = await ensureToken();
    const headers = { Accept: 'application/json', 'X-Cluster': 'cluster-default', Authorization: 'Bearer ' + token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await origFetch(CFG.api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401 && !retried) { TOKEN = null; return foys(method, path, body, true); }
    if (res.status === 401 || res.status === 403) { TOKEN = null; const err = new Error('basketball.nl weigert de sessie (' + res.status + '). Log opnieuw in en probeer het nog eens.'); err.status = res.status; throw err; }
    if (!res.ok) { let t = ''; try { t = (await res.text()).slice(0, 300); } catch (e) { /* */ } const err = new Error('HTTP ' + res.status + (t ? ': ' + t : '')); err.status = res.status; throw err; }
    if (res.status === 204) return null;
    const txt = await res.text();
    return txt ? JSON.parse(txt) : null;
  }
  /* Taakplanner-database: alleen een ingelogde beheerder mag de indeling lezen en wijzigen. De sessie
     (toegangs- en verversingstoken) blijft in deze closure: nooit loggen, tonen of opslaan. Na het
     sluiten of herladen van de pagina moet je dus opnieuw inloggen. */
  let SB = null; // { access_token, refresh_token, expires_at }
  let plannerStatus = () => {};
  function needLogin(msg) { const e = new Error(msg || 'Log eerst in bij de taakplanner.'); e.needLogin = true; return e; }
  async function sbAuth(grant, body) {
    let res;
    try {
      res = await origFetch(CFG.supabaseUrl + '/auth/v1/token?grant_type=' + grant, {
        method: 'POST', headers: { apikey: CFG.supabaseKey, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { throw new Error('Inloggen bij de taakplanner lukt nu niet. Controleer de internetverbinding.'); }
    let j = null; try { j = await res.json(); } catch (e) { /* */ }
    if (!res.ok || !j || !j.access_token) {
      const err = new Error(res.status === 400 ? 'E-mailadres of wachtwoord klopt niet.'
        : res.status === 429 ? 'Te veel pogingen. Wacht even en probeer het opnieuw.'
        : 'Inloggen bij de taakplanner lukt nu niet (' + res.status + ').');
      err.status = res.status; throw err;
    }
    SB = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600) };
    plannerStatus(true);
    return SB;
  }
  function sbLogin(email, password) { return sbAuth('password', { email, password }); }
  function sbDrop(msg) { SB = null; plannerStatus(false); return needLogin(msg || 'De taakplanner-sessie is verlopen. Log opnieuw in.'); }
  async function sbToken() {
    if (!SB) throw needLogin();
    if (SB.expires_at > Date.now() / 1000 + 30) return SB.access_token;
    try { await sbAuth('refresh_token', { refresh_token: SB.refresh_token }); } catch (e) { throw sbDrop(); }
    return SB.access_token;
  }
  async function sb(method, path, body, prefer) {
    const token = await sbToken();
    const headers = { apikey: CFG.supabaseKey, Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;
    const res = await origFetch(CFG.supabaseUrl + '/rest/v1/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401) throw sbDrop();
    if (!res.ok) throw new Error('Supabase ' + res.status + ': ' + (await res.text()).slice(0, 300));
    const txt = await res.text();
    return txt ? JSON.parse(txt) : null;
  }
  async function loadState() {
    const rows = await sb('GET', 'app_state?select=key,data&key=in.(wedstrijden,indeling,spelers,instellingen,poule,tellingen)');
    const d = {}; rows.forEach(r => { d[r.key] = r.data; });
    return { wedstrijden: d.wedstrijden || [], indeling: d.indeling || {}, spelers: d.spelers || [], poule: d.poule || [], instellingen: d.instellingen || {}, tellingen: d.tellingen || {} };
  }
  async function loadSyncFilled(matchIds) {
    const set = new Set();
    if (!matchIds.length) return set;
    const ids = matchIds.map(x => '"' + String(x).replace(/"/g, '') + '"').join(',');
    const rows = await sb('GET', 'sync_log?select=row_id,bondsnummer&status=eq.ok&actie=in.(toegevoegd,vervangen)&match_id=in.(' + ids + ')');
    (rows || []).forEach(r => set.add(r.row_id + '|' + r.bondsnummer));
    return set;
  }
  const officialsPath = id => '/competition/management-api/v1/matches/' + encodeURIComponent(id) + '/match-officials/all?matchId=' + encodeURIComponent(id);

  /* Persoon -> bondsnummer: eerst nbbId uit de taakplanner, anders members/lookup op achternaam en exact op naam */
  const lookupCache = {};
  async function resolve(pid, people) {
    const p = people.byId[pid];
    if (!p) return { pid, name: '(onbekende speler ' + pid + ')', bn: null, unresolved: true, warn: 'speler bestaat niet meer in de taakplanner' };
    const name = fullName(p);
    if (p.nbbId) return { pid, name, bn: String(p.nbbId) };
    const ach = String(p.achternaam || splitName(name).achternaam || '').trim();
    if (!ach) return { pid, name, bn: null, unresolved: true, warn: 'geen achternaam om op te zoeken' };
    if (!lookupCache[ach]) {
      lookupCache[ach] = foys('GET', '/foys/api/v2/ops/organisations/' + CFG.org + '/members/lookup?organisationId=' + CFG.org + '&maxResultCount=50&skipCount=0&search=' + encodeURIComponent(ach))
        .then(r => asItems(r)).then(async r => { await sleep(CFG.pauseMs); return r; });
    }
    const items = await lookupCache[ach];
    const hits = items.filter(m => nameMatches(m, name));
    if (hits.length === 1) return { pid, name, bn: bnOf(hits[0]) || null, found: true, unresolved: !bnOf(hits[0]) };
    if (hits.length > 1) return { pid, name, bn: null, unresolved: true, warn: hits.length + ' leden met exact deze naam in basketball.nl \u2014 vul het bondsnummer in de taakplanner in' };
    return { pid, name, bn: null, unresolved: true, warn: 'niet gevonden in basketball.nl' };
  }

  /* ===================== Officials: droge run, doorvoeren, hercontrole ===================== */
  async function dryRun(opts, log) {
    const data = await loadState();
    const people = buildPeople(data);
    const matches = selectMatches(data, opts);
    log('Wedstrijden in selectie: ' + matches.length);
    const syncFilled = await loadSyncFilled(matches.map(m => m.nbbId).filter(Boolean));
    const resolved = {}; const learned = {};
    const results = [];
    for (const m of matches) {
      const res = { match: m, ops: [], error: null, rows: null };
      results.push(res);
      if (!m.nbbId) { res.error = 'geen NBB-wedstrijdnummer in de taakplanner'; continue; }
      try {
        res.rows = asItems(await foys('GET', officialsPath(m.nbbId)));
      } catch (e) {
        if (e.status === 404) { res.error = 'wedstrijd niet gevonden op basketball.nl'; continue; }
        throw e;
      }
      await sleep(CFG.pauseMs);
      const slots = [];
      for (const d of desiredSlots(m, data.indeling)) {
        if (!d.pid) { slots.push(Object.assign({}, d, { name: '', bn: null })); continue; }
        if (!resolved[d.pid]) {
          resolved[d.pid] = await resolve(d.pid, people);
          if (resolved[d.pid].found && resolved[d.pid].bn && data.spelers.some(s => s.id === d.pid)) learned[d.pid] = resolved[d.pid].bn;
        }
        slots.push(Object.assign({}, d, resolved[d.pid]));
      }
      res.slots = slots;
      res.ops = planMatch(slots, res.rows, { allowClear: opts.allowClear, syncFilled, people }).ops;
      log('Bekeken: ' + m.date + ' ' + (m.time || '') + ' ' + m.homeTeam);
    }
    return { data, people, results, learned, syncFilled, opts };
  }

  async function execute(run, log) {
    const runId = uuid();
    const logRows = [];
    const base = (m, op) => ({ run_id: runId, match_id: String(m.nbbId || ''), wedstrijd_id: m.id, row_id: op.row ? op.row.id : null,
      role_id: op.roleId || null, slot: op.slot, speler_id: op.want && op.want.pid || null });
    for (const res of run.results) {
      if (res.error) { logRows.push({ run_id: runId, match_id: String(res.match.nbbId || ''), wedstrijd_id: res.match.id, actie: 'fout', status: 'fout', melding: res.error }); continue; }
      let todo = res.ops.filter(o => ['toevoegen', 'vervangen', 'leegmaken'].includes(o.type));
      // Leegmaken eerst: dan zijn personen vrij voor een andere rol in dezelfde wedstrijd
      todo.sort((a, b) => (a.type === 'leegmaken' ? 0 : 1) - (b.type === 'leegmaken' ? 0 : 1));
      for (let pass = 0; pass < 2 && todo.length; pass++) {
        const failed = [];
        for (const op of todo) {
          const bn = op.type === 'leegmaken' ? null : op.want.bn;
          try {
            await foys('PUT', '/competition/management-api/v1/matches/' + encodeURIComponent(res.match.nbbId) + '/match-officials/' + op.row.id, putBody(op.row, res.match.nbbId, bn));
            op.done = true;
            log((op.type === 'leegmaken' ? 'Leeggemaakt: ' : 'Ingevoerd: ') + res.match.nbbId + ' ' + ROLE_NAME[op.roleId] + (bn ? ' \u2192 ' + op.want.name : ''));
            logRows.push(Object.assign(base(res.match, op), { bondsnummer: bn, persoon: bn ? op.want.name : null,
              vorige_bondsnummer: op.cur ? op.cur.bn : null, vorige_persoon: op.cur ? op.cur.name : null,
              actie: op.type === 'toevoegen' ? 'toegevoegd' : op.type === 'vervangen' ? 'vervangen' : 'leeggemaakt', status: 'ok' }));
          } catch (e) {
            if (e.status === 401 || e.status === 403) throw e;
            op.error = e.message; failed.push(op);
          }
          await sleep(CFG.pauseMs);
        }
        todo = failed;
      }
      todo.forEach(op => logRows.push(Object.assign(base(res.match, op), { bondsnummer: op.want && op.want.bn || null, persoon: op.want && op.want.name || null, actie: 'fout', status: 'fout', melding: op.error })));
    }
    // Geleerde bondsnummers terugschrijven naar de spelers
    if (Object.keys(run.learned).length) {
      const patch = {}; Object.entries(run.learned).forEach(([pid, bn]) => { patch[pid] = { nbbId: bn }; });
      try { await sb('POST', 'rpc/nbb_patch_spelers', { p_patch: patch, p_nieuw: [] }); log('Bondsnummers vastgelegd voor ' + Object.keys(patch).length + ' speler(s)'); }
      catch (e) { log('Let op: bondsnummers niet opgeslagen \u2014 ' + e.message); }
    }
    // Hercontrole
    log('Hercontrole\u2026');
    const people = buildPeople(run.data);
    Object.entries(run.learned).forEach(([pid, bn]) => { people.knownBns.add(bn); });
    const check = [];
    for (const res of run.results) {
      if (res.error || !res.slots) continue;
      let rows;
      try { rows = asItems(await foys('GET', officialsPath(res.match.nbbId))); }
      catch (e) { if (e.status === 401 || e.status === 403) throw e; check.push({ match: res.match, error: e.message }); continue; }
      await sleep(CFG.pauseMs);
      const ops = planMatch(res.slots, rows, { allowClear: true, syncFilled: new Set(), people: { knownBns: new Set(), knownNames: new Set(), byId: {} } }).ops;
      check.push({ match: res.match, ops });
      ops.forEach(op => {
        if (!op.slot) return; // extra rij zonder planner-slot: niet relevant voor de status
        const now = op.row ? rowCurrent(op.row) : null;
        const ok = op.type === 'gelijk';
        const skipped = op.want && op.want.pid && !op.want.bn && !ok;
        logRows.push(Object.assign(base(res.match, op), { bondsnummer: op.want && op.want.bn || null, persoon: op.want && op.want.name || null,
          vorige_bondsnummer: now ? now.bn : null, vorige_persoon: now ? now.name : null, actie: 'controle',
          status: ok ? 'ok' : skipped ? 'overgeslagen' : 'afwijking',
          melding: ok ? (op.warn || null) : (op.warn || ('op basketball.nl staat ' + (now ? now.name : 'niemand'))) }));
      });
    }
    // Logboek wegschrijven (in blokken). PostgREST eist bij een bulk-insert dezelfde sleutels in
    // elke rij ("All object keys must match"), dus vullen we ontbrekende velden aan met null.
    const rows = uniformRows(logRows);
    for (let i = 0; i < rows.length; i += 200) {
      try { await sb('POST', 'sync_log', rows.slice(i, i + 200), 'return=minimal'); }
      catch (e) { log('Let op: logboek niet volledig opgeslagen \u2014 ' + e.message); break; }
    }
    return { runId, check, logRows };
  }

  /* ===================== Spelersimport ===================== */
  async function readNbbMembers(log) {
    const seasons = asItems(await foys('GET', '/competition/management-api/v1/seasons/lookup?sorting=name'));
    const season = seasons.find(s => s.isActive) || null;
    if (!season) throw new Error('Geen actief seizoen gevonden op basketball.nl');
    log('Seizoen: ' + (season.name || season.displayName || season.id));
    const teams = asItems(await foys('GET', '/competition/management-api/v1/teams?skipCount=0&maxResultCount=200&seasonId=' + encodeURIComponent(season.id)));
    log('Teams: ' + teams.length);
    const today = isoLocal(new Date());
    const byBn = {};
    for (const t of teams) {
      await sleep(CFG.pauseMs);
      const r = await foys('GET', '/competition/management-api/v1/teams/' + encodeURIComponent(t.id) + '/team-members?skipCount=0&maxResultCount=100&teamId=' + encodeURIComponent(t.id));
      const items = asItems(r);
      if (r && r.totalCount > items.length) log('Let op: ' + t.name + ' heeft meer dan ' + items.length + ' leden; alleen de eerste ' + items.length + ' gelezen');
      items.forEach(it => {
        if (it.endDate && String(it.endDate).slice(0, 10) < today) return;
        const p = it.person || {}; const bn = bnOf(p);
        if (!bn) return;
        const m = byBn[bn] || (byBn[bn] = { bn, fullName: p.fullName || memberName(p), firstName: p.firstName, nameInfix: p.nameInfix, lastName: p.lastName, teams: [], rollen: [] });
        if (!m.teams.includes(t.name)) m.teams.push(t.name);
        if (it.matchRole && it.matchRole.name) m.rollen.push(t.name + ': ' + it.matchRole.name);
      });
      log('Gelezen: ' + t.name + ' (' + items.length + ')');
    }
    return { season, teams, members: Object.values(byBn) };
  }

  /* ===================== Wedstrijdimport ===================== */
  /* Leest via dezelfde aanroepen als het scherm Wedstrijden van clubbeheer (eigen domein, met de sessie van de pagina). */
  async function club(path) {
    const res = await origFetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Cluster': 'cluster-default' } });
    if (res.status === 401 || res.status === 403) throw new Error('basketball.nl weigert de sessie (' + res.status + '). Log opnieuw in en probeer het nog eens.');
    if (!res.ok) throw new Error('basketball.nl: HTTP ' + res.status);
    return res.json();
  }
  async function clubAll(path) {
    const items = []; let total = 0;
    do {
      const r = await club(path + '&maxResultCount=200&skipCount=' + items.length);
      const part = asItems(r); total = r.totalCount == null ? part.length : r.totalCount;
      if (!part.length) break;
      items.push(...part); await sleep(CFG.pauseMs);
    } while (items.length < total);
    if (items.length < total) throw new Error('Programma niet volledig gelezen (' + items.length + ' van ' + total + ')');
    return items;
  }
  async function readProgramme(log) {
    const season = asItems(await club('/competition/management-api/v1/seasons/lookup?sorting=name')).find(s => s.isActive);
    if (!season) throw new Error('Geen actief seizoen gevonden op basketball.nl');
    log('Seizoen: ' + season.name);
    const competitions = await clubAll('/competition/club-user-api/v1/competitions?seasonId=' + encodeURIComponent(season.id));
    log('Competities: ' + competitions.length);
    const matches = await clubAll('/competition/management-api/v1/matches?showPast=false&showOnlyMatchesWithOrganisationsTeams=true&showMatchesWhereClubIsAwayTeam=true');
    log('Toekomstige wedstrijden (thuis en uit): ' + matches.length);
    if (!matches.length) throw new Error('Geen toekomstige wedstrijden gevonden op basketball.nl');
    return { season, competitions, matches };
  }
  async function readPeople(log) {
    const people = await clubAll('/foys/api/v1/management/people?sorting=lastName+asc&hasActiveMembership=true&skipActiveMembershipCheck=false&isUpForReview=false');
    log('Actieve leden: ' + people.length);
    if (!people.length || !people.some(m => Array.isArray(m.federationPersonTags))) throw new Error('Geen kwalificaties gevonden in de ledenlijst van basketball.nl');
    return people;
  }

  /* ===================== UI ===================== */
  if (root.__zoebasSync && root.__zoebasSync.show) { root.__zoebasSync.show(); return; }
  if (!/(^|\.)basketball\.nl$/.test(root.location.hostname)) {
    alert('Start deze bookmarklet op club.basketball.nl (ingelogd in clubbeheer).');
    return;
  }

  host = document.createElement('div');
  installTap();
  host.id = 'zoebas-sync-host';
  // Aan <html> hangen i.p.v. <body>: de clubbeheer-app ververst bij navigatie delen van de body.
  // Een waakhond hangt het paneel terug als het toch uit de DOM verdwijnt.
  const attach = () => { if (!host.isConnected) (document.documentElement || document.body).appendChild(host); };
  attach();
  setInterval(attach, 1000);
  const sh = host.attachShadow({ mode: 'open' });
  sh.innerHTML = `<style>
    :host{all:initial}
    .p{position:fixed;top:12px;right:12px;bottom:12px;width:min(760px,calc(100vw - 24px));z-index:2147483646;background:#fff;color:#121722;
      font:13px/1.45 Inter,system-ui,-apple-system,Segoe UI,sans-serif;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}
    .h{background:#13110a;color:#fff;border-bottom:3px solid #e0b000;padding:10px 14px;display:flex;align-items:center;gap:10px}
    .h{flex-wrap:wrap}.h .tabs{order:9;flex-basis:100%}.h b{font-size:15px}.h .sp{flex:1}
    .ses{font-size:11px;border-radius:999px;padding:1px 8px;background:#3a3a3a;color:#ddd}.ses.ok{background:#166534;color:#fff}.ses.bad{background:#991b1b;color:#fff}
    .login{max-width:340px}.login input{display:block;box-sizing:border-box;width:100%;font:inherit;color:#121722;background:#fff;border:1px solid #dfe4ec;border-radius:8px;padding:8px 10px;margin:0 0 8px}
    .login input:focus{outline:2px solid #e0b000;outline-offset:1px}
    .tabs{display:flex;gap:4px}
    button{font:inherit;border:1px solid #dfe4ec;background:#fff;color:#121722;border-radius:8px;padding:6px 12px;cursor:pointer}
    button:hover{border-color:#6a7585}
    button.pri{background:#e0b000;border-color:#e0b000;color:#13110a;font-weight:600}
    button.dng{background:#b91c1c;border-color:#b91c1c;color:#fff;font-weight:600}
    button:disabled{opacity:.5;cursor:default}
    .h button{background:transparent;color:#fff;border-color:#555}.h button.on{background:#e0b000;color:#13110a;border-color:#e0b000}
    .b{flex:1;overflow:auto;padding:12px 14px}
    .f{border-top:1px solid #dfe4ec;padding:10px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .muted{color:#6a7585}.small{font-size:12px}
    .weeks{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 10px}
    .weeks label,.opt{display:inline-flex;gap:5px;align-items:center;border:1px solid #dfe4ec;border-radius:999px;padding:3px 10px;cursor:pointer}
    .opt{border:none;padding:2px 0;margin-right:14px}
    table{width:100%;border-collapse:collapse;margin:4px 0 14px}
    th,td{text-align:left;padding:4px 6px;border-bottom:1px solid #eef1f5;vertical-align:top}
    table.ops{table-layout:fixed}table.ops th:nth-child(1){width:20%}table.ops th:nth-child(4){width:26%}
    th{font-size:11px;text-transform:uppercase;letter-spacing:.03em;color:#6a7585}
    .mh{font-weight:600;margin-top:8px;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
    .mh a{color:#2563eb;font-weight:400;font-size:12px}
    .tag{display:inline-block;border-radius:999px;padding:0 8px;font-size:11px;font-weight:600}
    .t-gelijk{background:#e7f6ec;color:#166534}.t-toevoegen{background:#dbeafe;color:#1e40af}.t-vervangen{background:#fef3c7;color:#92400e}
    .t-leegmaken{background:#fee2e2;color:#991b1b}.t-overslaan{background:#eef1f5;color:#475569}.t-fout,.t-afwijking{background:#fee2e2;color:#991b1b}
    .warn{color:#b45309;font-size:12px}.err{color:#b91c1c}
    .log{font:11px/1.4 ui-monospace,Menlo,monospace;color:#6a7585;white-space:pre-wrap;max-height:110px;overflow:auto;background:#f6f7f9;border-radius:6px;padding:6px 8px;margin-top:8px}
    .sum{display:flex;gap:10px;flex-wrap:wrap;margin:6px 0 10px}
    .sum span{background:#eef1f5;border-radius:6px;padding:3px 8px}
    .hide{display:none}
  </style>
  <div class="p">
    <div class="h"><b>Taakplanner \u2192 basketball.nl</b><span class="ses" id="ses">sessie \u2026</span><span class="ses bad" id="pls">planner: niet ingelogd</span><span class="sp"></span>
      <div class="tabs"><button data-tab="off" class="on">Officials</button><button data-tab="spl">Spelers</button><button data-tab="wed">Wedstrijden</button><button data-tab="lic">Licenties</button></div>
      <button id="x" title="Sluiten">\u2715</button></div>
    <div class="b" id="body"></div>
    <div class="f" id="foot"></div>
  </div>`;
  const $ = s => sh.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtD = d => { const x = new Date(d + 'T00:00:00'); return x.toLocaleDateString('nl-NL', { weekday: 'short', day: '2-digit', month: '2-digit' }); };
  const matchUrl = id => 'https://club.basketball.nl/management/' + CFG.org + '/spas/competition/matches/' + encodeURIComponent(id);
  const state = { tab: 'off', busy: false, run: null, done: null, imp: null, wed: null, lic: null, logLines: [] };
  function log(s) { state.logLines.push(s); const el = $('#log'); if (el) { el.textContent = state.logLines.slice(-200).join('\n'); el.scrollTop = el.scrollHeight; } }
  function setBusy(b) { state.busy = b; sh.querySelectorAll('.f button').forEach(x => { x.disabled = b; }); }
  function fail(e) {
    setBusy(false); log('FOUT: ' + e.message);
    if (e && e.needLogin) { state.run = null; state.imp = null; state.wed = null; state.lic = null; cached = null; return renderLogin(e.message); }
    const el = $('#msg'); if (el) el.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
  }

  $('#x').onclick = () => { host.style.display = 'none'; };
  sh.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
    if (state.busy) return;
    state.tab = b.dataset.tab; sh.querySelectorAll('[data-tab]').forEach(x => x.classList.toggle('on', x === b)); render();
  });

  let cached = null;
  async function ensureState() { if (!cached) cached = await loadState(); return cached; }

  function render() { if (!SB) return renderLogin(); state.tab === 'off' ? renderOfficials() : state.tab === 'wed' ? renderWedstrijden() : state.tab === 'lic' ? renderLicenties() : renderSpelers(); }

  /* ---------- Inloggen bij de taakplanner ---------- */
  function renderLogin(msg) {
    const body = $('#body'), foot = $('#foot');
    body.innerHTML = `<form class="login" id="lf" autocomplete="on">
      <p><b>Log in bij de taakplanner</b></p>
      <p class="muted">De database van de taakplanner is afgeschermd. Log in met het beheeraccount van de taakplanner.
        De sessie blijft alleen in het geheugen van deze pagina; na sluiten of herladen log je opnieuw in.</p>
      <input id="lm" type="email" placeholder="E-mailadres" aria-label="E-mailadres" autocomplete="username" autocapitalize="none" spellcheck="false" required>
      <input id="lp" type="password" placeholder="Wachtwoord" aria-label="Wachtwoord" autocomplete="current-password" required>
      <div id="msg">${msg ? '<p class="err">' + esc(msg) + '</p>' : ''}</div>
      <button class="pri" id="lb" type="submit">Inloggen</button>
    </form>`;
    foot.innerHTML = '';
    $('#lf').onsubmit = async ev => {
      ev.preventDefault();
      const mail = $('#lm').value.trim(), pw = $('#lp').value;
      if (!mail || !pw) return;
      const btn = $('#lb'); btn.disabled = true; btn.textContent = 'Bezig\u2026'; $('#msg').innerHTML = '';
      try { await sbLogin(mail, pw); render(); }
      catch (e) {
        if (!$('#lf')) return;
        btn.disabled = false; btn.textContent = 'Inloggen'; $('#lp').value = '';
        $('#msg').innerHTML = '<p class="err">' + esc(e.message) + '</p>';
      }
    };
  }

  /* ---------- Officials ---------- */
  async function renderOfficials() {
    const body = $('#body'), foot = $('#foot');
    if (state.done) return renderDone();
    if (state.run) return renderPlan();
    body.innerHTML = '<p class="muted">Gegevens laden\u2026</p>'; foot.innerHTML = '';
    let data; try { data = await ensureState(); } catch (e) { if (e.needLogin) return renderLogin(e.message); body.innerHTML = '<p class="err">' + esc(e.message) + '</p>'; return; }
    const today = isoLocal(new Date()); const curMonday = mondayOf(today);
    // Alleen echte datums (JJJJ-MM-DD) doorlaten: deze lijst komt uit de database en belandt hieronder in de pagina
    // van club.basketball.nl. Zonder deze controle kon een bewerkte waarde daar code laten draaien.
    const pub = [...(data.instellingen.gepubliceerd || [])].map(String).filter(w => /^\d{4}-\d{2}-\d{2}$/.test(w)).sort();
    const weekCount = w => (data.wedstrijden || []).filter(m => !m.away && m.date && mondayOf(m.date) === w).length;
    body.innerHTML = `<p>Kies de gepubliceerde weken die je wilt doorvoeren. De taakplanner is leidend: nieuwe namen worden toegevoegd, gewijzigde vervangen.
      Er wordt pas iets geschreven als je na de droge run op <b>Doorvoeren</b> klikt.</p>
      <div class="weeks">${pub.map(w => `<label><input type="checkbox" value="${esc(w)}" ${w >= curMonday ? 'checked' : ''}> week ${esc(fmtD(w))} <span class="muted">(${weekCount(w)})</span></label>`).join('') || '<span class="muted">Er zijn nog geen weken gepubliceerd in de taakplanner.</span>'}</div>
      <label class="opt"><input type="checkbox" id="past"> ook wedstrijden in het verleden</label>
      <label class="opt"><input type="checkbox" id="clr" checked> rijen leegmaken als de plek in de planner leeg is</label>
      <p class="small muted">Leegmaken gebeurt alleen bij rijen die door de sync zijn gevuld of waarvan de persoon in de taakplanner staat.</p>
      <div id="msg"></div><div class="log" id="log"></div>`;
    foot.innerHTML = '<button class="pri" id="dry">Droge run</button>';
    $('#dry').onclick = async () => {
      const weeks = [...sh.querySelectorAll('.weeks input:checked')].map(i => i.value);
      if (!weeks.length) { $('#msg').innerHTML = '<p class="err">Kies minstens \u00e9\u00e9n week.</p>'; return; }
      setBusy(true); state.logLines = []; log('Droge run gestart');
      try {
        cached = null;
        state.run = await dryRun({ weeks, includePast: $('#past').checked, allowClear: $('#clr').checked, today }, log);
        setBusy(false); renderPlan();
      } catch (e) { fail(e); }
    };
  }

  function opsTable(ops) {
    return `<table class="ops"><thead><tr><th>Rol</th><th>Nu op basketball.nl</th><th>Taakplanner</th><th>Actie</th></tr></thead><tbody>${ops.map(op => `<tr>
      <td>${esc(SLOT_LABEL[op.slot] || ROLE_NAME[op.roleId] || '')}</td>
      <td>${op.cur ? esc(op.cur.name) : '<span class="muted">leeg</span>'}</td>
      <td>${op.want && op.want.pid ? esc(op.want.name) + (op.want.bn ? ' <span class="muted small">' + esc(op.want.bn) + '</span>' : '') : '<span class="muted">leeg</span>'}</td>
      <td><span class="tag t-${op.type}">${op.type}</span>${op.warn ? '<div class="warn">' + esc(op.warn) + '</div>' : ''}${op.error ? '<div class="err small">' + esc(op.error) + '</div>' : ''}</td></tr>`).join('')}</tbody></table>`;
  }

  function renderPlan() {
    const run = state.run, body = $('#body'), foot = $('#foot');
    const all = run.results.flatMap(r => r.ops);
    const cnt = t => all.filter(o => o.type === t).length;
    const errs = run.results.filter(r => r.error).length;
    const changes = cnt('toevoegen') + cnt('vervangen') + cnt('leegmaken');
    const showAll = state.showAll;
    const visible = run.results.filter(r => showAll || r.error || r.ops.some(o => o.type !== 'gelijk' || o.warn));
    body.innerHTML = `<div class="sum"><span>${run.results.length} wedstrijden</span><span>${cnt('gelijk')} gelijk</span><span>${cnt('toevoegen')} toevoegen</span>
      <span>${cnt('vervangen')} vervangen</span><span>${cnt('leegmaken')} leegmaken</span><span>${cnt('overslaan')} overslaan</span>${errs ? `<span class="err">${errs} niet gevonden</span>` : ''}</div>
      <label class="opt"><input type="checkbox" id="sa" ${showAll ? 'checked' : ''}> ook wedstrijden zonder wijzigingen tonen</label>
      ${Object.keys(run.learned).length ? `<p class="small muted">${Object.keys(run.learned).length} bondsnummer(s) gevonden via de ledenlijst; die worden bij doorvoeren in de taakplanner opgeslagen.</p>` : ''}
      ${visible.map(r => `<div class="mh">${fmtD(r.match.date)} ${esc(r.match.time || '')} \u00b7 ${esc(r.match.homeTeam)} \u2013 ${esc(r.match.awayTeam)}
        <a href="${matchUrl(r.match.nbbId)}" target="_blank" rel="noopener">${esc(r.match.nbbId || '\u2014')}</a></div>
        ${r.error ? `<p class="err small">${esc(r.error)}</p>` : opsTable(r.ops)}`).join('') || '<p class="muted">Alles staat al goed.</p>'}
      <div id="msg"></div><div class="log" id="log"></div>`;
    log('Droge run klaar: ' + changes + ' wijziging(en)');
    $('#sa').onchange = e => { state.showAll = e.target.checked; renderPlan(); };
    foot.innerHTML = `<button id="back">Terug</button><span style="flex:1"></span>
      <button class="${changes ? 'dng' : 'pri'}" id="go">${changes ? 'Doorvoeren (' + changes + ' wijziging' + (changes === 1 ? '' : 'en') + ')' : 'Status vastleggen in taakplanner'}</button>`;
    $('#back').onclick = () => { state.run = null; renderOfficials(); };
    $('#go').onclick = async () => {
      if (changes && !confirm(changes + ' wijziging(en) doorvoeren op basketball.nl?')) return;
      setBusy(true);
      try { state.done = await execute(run, log); setBusy(false); renderDone(); } catch (e) { fail(e); }
    };
  }

  function renderDone() {
    const d = state.done, body = $('#body'), foot = $('#foot');
    const dev = d.logRows.filter(r => r.actie === 'controle' && r.status === 'afwijking');
    const fouten = d.logRows.filter(r => r.status === 'fout');
    const done = d.logRows.filter(r => ['toegevoegd', 'vervangen', 'leeggemaakt'].includes(r.actie));
    body.innerHTML = `<div class="sum"><span>${done.length} doorgevoerd</span><span>${dev.length ? '<b class="err">' + dev.length + ' afwijking(en)</b>' : '0 afwijkingen'}</span>${fouten.length ? `<span class="err">${fouten.length} fout(en)</span>` : ''}</div>
      <p>Hercontrole na het doorvoeren:</p>
      ${d.check.filter(c => c.error || c.ops.some(o => o.type !== 'gelijk')).map(c => `<div class="mh">${fmtD(c.match.date)} ${esc(c.match.time || '')} \u00b7 ${esc(c.match.homeTeam)}
        <a href="${matchUrl(c.match.nbbId)}" target="_blank" rel="noopener">${esc(c.match.nbbId)}</a></div>${c.error ? `<p class="err small">${esc(c.error)}</p>` : opsTable(c.ops)}`).join('') || '<p>Alles klopt: basketball.nl komt overeen met de taakplanner.</p>'}
      ${fouten.length ? '<p class="err">Fouten:</p><ul>' + fouten.map(f => '<li>' + esc(f.match_id + ' ' + (f.slot || '') + ': ' + f.melding) + '</li>').join('') + '</ul>' : ''}
      <p class="small muted">Resultaat vastgelegd in de taakplanner (sync_log, run ${esc(d.runId.slice(0, 8))}).</p>
      <div class="log" id="log"></div>`;
    log('Klaar');
    foot.innerHTML = '<button class="pri" id="again">Nieuwe droge run</button>';
    $('#again').onclick = () => { state.done = null; state.run = null; cached = null; renderOfficials(); };
  }

  /* ---------- Spelers ---------- */
  async function renderSpelers() {
    const body = $('#body'), foot = $('#foot');
    if (state.imp) return renderImport();
    body.innerHTML = `<p>Leest alle teams van het actieve seizoen en hun leden uit basketball.nl (alleen lezen) en vult in de taakplanner het
      <b>bondsnummer</b> en de <b>NBB-teams</b> aan. Teams, rol, niveau en status in de taakplanner blijven ongemoeid.</p>
      <div id="msg"></div><div class="log" id="log"></div>`;
    foot.innerHTML = '<button class="pri" id="read">Teams en leden lezen</button>';
    $('#read').onclick = async () => {
      setBusy(true); state.logLines = []; log('Lezen gestart');
      try {
        cached = null;
        const data = await ensureState();
        const nbb = await readNbbMembers(log);
        const taken = countTasks(data.wedstrijden, data.indeling, isoLocal(new Date()));
        const poule = new Set((data.poule || []).map(x => x.id));
        state.imp = Object.assign(planPlayerImport(data.spelers, nbb.members), { nbb, taken, poule });
        setBusy(false); renderImport();
      } catch (e) { fail(e); }
    };
  }

  function renderImport() {
    const imp = state.imp, body = $('#body'), foot = $('#foot');
    const nieuwBn = imp.changes.filter(c => c.nieuwBn).length;
    body.innerHTML = `<div class="sum"><span>${imp.nbb.members.length} NBB-leden in ${imp.nbb.teams.length} teams</span><span>${nieuwBn} nieuw bondsnummer</span>
      <span>${imp.changes.length} speler(s) bijgewerkt</span><span>${imp.nieuw.length} nieuw in basketball.nl</span><span${imp.ontbreekt.length ? ' class="err"' : ''}>${imp.ontbreekt.length} niet in basketball.nl</span>${imp.dubbel.length + imp.conflict.length ? `<span class="err">${imp.dubbel.length + imp.conflict.length} twijfelgeval(len)</span>` : ''}</div>
      ${imp.changes.length ? `<p><b>Wijzigingen</b></p><table><thead><tr><th>Speler</th><th>Bondsnr.</th><th>NBB-teams nu</th><th>Wordt</th></tr></thead><tbody>${imp.changes.map(c => `<tr><td>${esc(c.naam)}</td><td>${esc(c.bn)}${c.nieuwBn ? ' <span class="tag t-toevoegen">nieuw</span>' : ''}</td><td>${esc(c.van.join(', ') || '\u2014')}</td><td>${esc(c.naar.join(', ') || '\u2014')}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Bondsnummers en NBB-teams zijn al bijgewerkt.</p>'}
      ${imp.dubbel.length || imp.conflict.length ? `<p><b>Twijfelgevallen</b> \u2014 niet gekoppeld; vul het bondsnummer in de taakplanner in:</p><ul>${imp.dubbel.map(x => `<li>${esc(x.member.fullName)} (${esc(x.member.bn)}): ${x.kandidaten.length} spelers met deze naam</li>`).join('')}${imp.conflict.map(x => `<li>${esc(x.member.fullName)} (${esc(x.member.bn)}): speler is al gekoppeld aan ${esc(x.ander)}</li>`).join('')}</ul>` : ''}
      ${imp.ontbreekt.length ? (() => {
        const t = id => imp.taken[id] || { totaal: 0, komend: 0 };
        const rows = imp.ontbreekt.slice().sort((a, b) => t(b.id).komend - t(a.id).komend || t(b.id).totaal - t(a.id).totaal || a.naam.localeCompare(b.naam));
        return `<p><b>Niet in basketball.nl</b> \u2014 in de taakplanner (niet inactief), maar in geen enkel team van het actieve seizoen. Wie nog taken heeft, kan niet worden doorgevoerd.
          Vink aan wie je uit de taakplanner wilt verwijderen; hun taken worden leeggemaakt. Poule-leden kun je hier niet verwijderen.</p>
        <table><thead><tr><th></th><th>Naam</th><th>Team taakplanner</th><th>Bondsnr.</th><th>Komende taken</th><th>Totaal</th></tr></thead><tbody>${rows.map(o => `<tr><td>${imp.poule.has(o.id) ? '<span class="tag t-overslaan">poule</span>' : `<input type="checkbox" data-del="${esc(o.id)}">`}</td><td>${esc(o.naam)}</td><td>${esc(o.team || '\u2014')}</td><td>${esc(o.bn || '\u2014')}</td><td>${t(o.id).komend ? `<span class="tag t-leegmaken">${t(o.id).komend}</span>` : '0'}</td><td>${t(o.id).totaal}</td></tr>`).join('')}</tbody></table>
        <p><button class="dng" id="del">Aangevinkte spelers verwijderen</button> <span class="muted small">Er wordt eerst een backup (JSON) gedownload.</span></p>`;
      })() : ''}
      ${imp.nieuw.length ? `<p><b>Nieuw in basketball.nl</b> \u2014 niet in de taakplanner. Vink aan wie je als speler wilt toevoegen (met team uit basketball.nl, zonder rol):</p>
        <table><thead><tr><th></th><th>Naam</th><th>Bondsnr.</th><th>Team(s)</th></tr></thead><tbody>${imp.nieuw.map((m, i) => `<tr><td><input type="checkbox" data-new="${i}"></td><td>${esc(m.fullName)}</td><td>${esc(m.bn)}</td><td>${esc(m.rollen.join(', ') || m.teams.join(', '))}</td></tr>`).join('')}</tbody></table>` : ''}
      <div id="msg"></div><div class="log" id="log"></div>`;
    foot.innerHTML = `<button id="back">Terug</button><span style="flex:1"></span><button class="pri" id="save">Opslaan in taakplanner</button>`;
    $('#back').onclick = () => { state.imp = null; renderSpelers(); };
    if ($('#del')) $('#del').onclick = () => removeSelected(imp);
    $('#save').onclick = async () => {
      const nieuw = [...sh.querySelectorAll('[data-new]:checked')].map(i => newSpelerFromMember(imp.nieuw[Number(i.dataset.new)]));
      if (!Object.keys(imp.patch).length && !nieuw.length) { $('#msg').innerHTML = '<p class="muted">Niets op te slaan.</p>'; return; }
      setBusy(true);
      try {
        const n = await sb('POST', 'rpc/nbb_patch_spelers', { p_patch: imp.patch, p_nieuw: nieuw });
        log('Opgeslagen: ' + Object.keys(imp.patch).length + ' bijgewerkt, ' + nieuw.length + ' toegevoegd (' + n + ' spelers totaal)');
        state.imp = null; cached = null; setBusy(false);
        $('#body').innerHTML = `<p>Opgeslagen in de taakplanner: ${Object.keys(imp.patch).length} speler(s) bijgewerkt, ${nieuw.length} toegevoegd.</p><div class="log" id="log"></div>`;
        log('Klaar');
        $('#foot').innerHTML = '<button id="back2">Opnieuw lezen</button>';
        $('#back2').onclick = () => renderSpelers();
      } catch (e) { fail(e); }
    };
  }

  /* ---------- Wedstrijden ---------- */
  function renderWedstrijden() {
    const body = $('#body'), foot = $('#foot');
    if (state.wed) return renderWedPlan();
    body.innerHTML = `<p>Leest het programma (thuis en uit) uit basketball.nl, alleen lezen, en vergelijkt het op wedstrijdnummer met de taakplanner.
      Thuiswedstrijden krijgen de <b>minimale scheidsrechterseis</b> van hun divisie en zo nodig de schotklok. Een hogere eis die je zelf hebt ingesteld blijft staan.</p>
      <p class="small muted">Verplaatste wedstrijden houden hun indeling. Wedstrijden zonder aanvangstijd worden overgeslagen. Er wordt niets verwijderd.</p>
      <div id="msg"></div><div class="log" id="log"></div>`;
    foot.innerHTML = '<button class="pri" id="wread">Programma lezen (droge run)</button>';
    $('#wread').onclick = async () => {
      setBusy(true); state.logLines = []; log('Lezen gestart');
      try {
        cached = null; const data = await ensureState();
        const src = await readProgramme(log);
        state.wed = { src, plan: planMatchImport(data, src.matches, src.competitions, isoLocal(new Date())) };
        setBusy(false); renderWedPlan();
      } catch (e) { fail(e); }
    };
  }
  function renderWedPlan() {
    const plan = state.wed.plan, body = $('#body'), foot = $('#foot');
    const teams = x => esc(x.homeTeam) + ' \u2013 ' + esc(x.awayTeam);
    const when = x => esc(fmtD(x.date)) + ' ' + esc(x.time || '');
    const link = id => `<a href="${matchUrl(id)}" target="_blank" rel="noopener">${esc(id)}</a>`;
    const eis = f => f.away ? '<span class="muted">uit</span>' : esc(f.niveau.label) + '<div class="' + (f.niveau.onbekend || f.niveau.nbb ? 'warn' : 'small muted') + '">' + esc(eisLabel(f.niveau)) + '</div>';
    const box = f => `<input type="checkbox" data-wed="${esc(f.nbbId)}" aria-label="${esc(f.homeTeam + ' - ' + f.awayTeam)}" checked>`;
    const nTaken = n => n ? `<div class="warn">let op: ${n} ${n === 1 ? 'taak' : 'taken'} ingedeeld</div>` : '';
    const lijst = (titel, rows, uitleg) => rows.length ? `<p><b>${titel} (${rows.length})</b> \u2014 ${uitleg}</p><table><tbody>${rows.map(r => { const x = r.f || r.cur; return `<tr><td>${when(x)}</td><td>${teams(x)}${nTaken(r.taken)}</td><td>${link(x.nbbId)}</td></tr>`; }).join('')}</tbody></table>` : '';
    const thuis = plan.nieuw.filter(x => !x.f.away).length;
    body.innerHTML = `<div class="sum"><span>${plan.nieuw.length} nieuw (${thuis} thuis, ${plan.nieuw.length - thuis} uit)</span><span>${plan.gewijzigd.length} gewijzigd</span><span>${plan.gelijk} gelijk</span>
      <span>${plan.zonderTijd.length} zonder tijd</span>${plan.verdwenen.length ? `<span class="err">${plan.verdwenen.length} niet meer in programma</span>` : ''}</div>
      ${plan.gewijzigd.length ? `<p><b>Gewijzigd</b></p><table><thead><tr><th></th><th>Wedstrijd</th><th>Wijziging</th><th>Nr.</th></tr></thead><tbody>${plan.gewijzigd.map(x => `<tr><td>${box(x.f)}</td><td>${teams(x.wed)}</td><td>${x.diff.map(esc).join('<br>')}${nTaken(x.taken)}</td><td>${link(x.f.nbbId)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${plan.nieuw.length ? `<p><b>Nieuw</b></p><table><thead><tr><th></th><th>Datum</th><th>Wedstrijd</th><th>Niveau en eis</th><th>Nr.</th></tr></thead><tbody>${plan.nieuw.map(x => `<tr><td>${box(x.f)}</td><td>${when(x.f)}</td><td>${teams(x.wed)}</td><td>${eis(x.f)}</td><td>${link(x.f.nbbId)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${lijst('Zonder aanvangstijd', plan.zonderTijd, 'worden overgeslagen; komen mee zodra er een tijd bekend is.')}
      ${lijst('Niet gepland', plan.nietGepland, 'hebben op basketball.nl een andere status; worden overgeslagen.')}
      ${lijst('Niet meer in het programma', plan.verdwenen, 'staan wel in de taakplanner. Controleer en verwijder ze daar zelf.')}
      ${plan.nieuw.length + plan.gewijzigd.length ? '' : '<p>De taakplanner is bij: geen nieuwe of gewijzigde wedstrijden.</p>'}
      <div id="msg"></div><div class="log" id="log"></div>`;
    log('Droge run klaar');
    foot.innerHTML = `<button id="back">Terug</button><span style="flex:1"></span>${plan.nieuw.length + plan.gewijzigd.length ? '<button class="pri" id="wsave">Doorvoeren in taakplanner</button>' : ''}`;
    $('#back').onclick = () => { state.wed = null; renderWedstrijden(); };
    if ($('#wsave')) $('#wsave').onclick = async () => {
      const chosen = new Set([...sh.querySelectorAll('[data-wed]:checked')].map(i => i.dataset.wed));
      if (!chosen.size) { $('#msg').innerHTML = '<p class="muted">Vink eerst wedstrijden aan.</p>'; return; }
      setBusy(true);
      try {
        // Vers inlezen vlak voor het schrijven, en alleen schrijven als niemand er intussen aan zat (updated_at).
        const row = await readLocked('wedstrijden');
        cached = null; const data = await ensureState();
        const vers = planMatchImport(Object.assign({}, data, { wedstrijden: row.data }), state.wed.src.matches, state.wed.src.competitions, isoLocal(new Date()));
        const lijstNieuw = mergeMatches(row.data, vers, chosen);
        const nN = vers.nieuw.filter(x => chosen.has(x.f.nbbId)).length, nG = vers.gewijzigd.filter(x => chosen.has(x.f.nbbId)).length;
        await writeLocked('wedstrijden', row, lijstNieuw);
        state.wed = null; cached = null; setBusy(false);
        $('#body').innerHTML = `<p>Opgeslagen in de taakplanner: <b>${nN}</b> toegevoegd, <b>${nG}</b> bijgewerkt (${lijstNieuw.length} wedstrijden totaal). Er is een backup (JSON) gedownload.</p><div class="log" id="log"></div>`;
        log('Klaar'); $('#foot').innerHTML = '<button id="back2">Opnieuw lezen</button>'; $('#back2').onclick = () => renderWedstrijden();
      } catch (e) { fail(e); }
    };
  }

  /* ---------- Licenties ---------- */
  function renderLicenties() {
    const body = $('#body'), foot = $('#foot');
    if (state.lic) return renderLicPlan();
    body.innerHTML = `<p>Leest de scheidsrechtersdiploma's van alle actieve leden uit basketball.nl, alleen lezen, en vergelijkt ze met het niveau van de spelers in de taakplanner.</p>
      <p class="small muted">F-diploma en Basketbalscheidsrechter 2 worden BS2; E-diploma en Basketbalscheidsrechter 3 (ook in opleiding) of hoger worden BS3. Verlopen diploma's tellen niet mee. Een niveau wordt alleen verhoogd, nooit verlaagd.</p>
      <div id="msg"></div><div class="log" id="log"></div>`;
    foot.innerHTML = '<button class="pri" id="lread">Licenties lezen (droge run)</button>';
    $('#lread').onclick = async () => {
      setBusy(true); state.logLines = []; log('Lezen gestart');
      try {
        cached = null; const data = await ensureState(); const people = await readPeople(log);
        state.lic = { people, plan: planLicenses(data.spelers, people, isoLocal(new Date())) };
        setBusy(false); renderLicPlan();
      } catch (e) { fail(e); }
    };
  }
  function renderLicPlan() {
    const plan = state.lic.plan, body = $('#body'), foot = $('#foot');
    const dip = x => esc((x.diplomas || []).join(', ') || '\u2014');
    body.innerHTML = `<div class="sum"><span>${plan.wijzigen.length} te verhogen</span><span>${plan.gelijk} gelijk</span><span>${plan.hoger.length} hoger in taakplanner</span><span>${plan.nietGevonden.length} niet gevonden</span></div>
      ${plan.wijzigen.length ? `<p><b>Te verhogen</b></p><table><thead><tr><th></th><th>Speler</th><th>Nu</th><th>Wordt</th><th>Diploma op basketball.nl</th></tr></thead><tbody>${plan.wijzigen.map(x => `<tr><td><input type="checkbox" data-lic="${esc(x.id)}" aria-label="${esc(x.naam)}" checked></td><td>${esc(x.naam)} <span class="muted small">${esc(x.team)}</span></td><td>${esc(x.nu || '\u2014')}</td><td><b>${esc(x.wordt)}</b></td><td>${dip(x)}</td></tr>`).join('')}</tbody></table>` : '<p>De licenties in de taakplanner zijn bij.</p>'}
      ${plan.hoger.length ? `<p><b>Hoger in de taakplanner</b> \u2014 blijft staan; controleer of dit klopt.</p><table><thead><tr><th>Speler</th><th>Taakplanner</th><th>basketball.nl</th></tr></thead><tbody>${plan.hoger.map(x => `<tr><td>${esc(x.naam)} <span class="muted small">${esc(x.team)}</span></td><td>${esc(x.nu)}</td><td>${dip(x)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${plan.nietGevonden.length ? `<p><b>Niet gevonden</b> bij de actieve leden (niets gewijzigd): ${plan.nietGevonden.map(x => esc(x.naam)).join(', ')}.</p>` : ''}
      <div id="msg"></div><div class="log" id="log"></div>`;
    log('Droge run klaar');
    foot.innerHTML = `<button id="back">Terug</button><span style="flex:1"></span>${plan.wijzigen.length ? '<button class="pri" id="lsave">Opslaan in taakplanner</button>' : ''}`;
    $('#back').onclick = () => { state.lic = null; renderLicenties(); };
    if ($('#lsave')) $('#lsave').onclick = async () => {
      const chosen = new Set([...sh.querySelectorAll('[data-lic]:checked')].map(i => i.dataset.lic));
      if (!chosen.size) { $('#msg').innerHTML = '<p class="muted">Vink eerst spelers aan.</p>'; return; }
      setBusy(true);
      try {
        const row = await readLocked('spelers');
        const vers = planLicenses(row.data, state.lic.people, isoLocal(new Date()));
        const n = vers.wijzigen.filter(x => chosen.has(x.id)).length;
        await writeLocked('spelers', row, mergeLicenses(row.data, vers, chosen));
        state.lic = null; cached = null; setBusy(false);
        $('#body').innerHTML = `<p>Opgeslagen in de taakplanner: licentie van <b>${n}</b> speler(s) bijgewerkt. Er is een backup (JSON) gedownload.</p><div class="log" id="log"></div>`;
        log('Klaar'); $('#foot').innerHTML = '<button id="back2">Opnieuw lezen</button>'; $('#back2').onclick = () => renderLicenties();
      } catch (e) { fail(e); }
    };
  }

  /* Lijst vers inlezen en alleen terugschrijven als niemand er intussen aan zat (updated_at), met een backup vooraf. */
  async function readLocked(key) {
    const row = (await sb('GET', 'app_state?select=data,updated_at&key=eq.' + key))[0];
    if (!row || !Array.isArray(row.data)) throw new Error('Geen ' + key + ' gevonden in de taakplanner');
    return row;
  }
  async function writeLocked(key, row, data) {
    downloadJson('taakplanner-backup-' + key + '-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json', row.data);
    const saved = await sb('PATCH', 'app_state?key=eq.' + key + '&updated_at=eq.' + encodeURIComponent(row.updated_at) + '&select=key', { data, updated_at: new Date().toISOString() }, 'return=representation');
    if (!saved || !saved.length) throw new Error('De gegevens (' + key + ') zijn intussen in de taakplanner gewijzigd; er is niets opgeslagen. Lees opnieuw en probeer het nog eens.');
  }

  function downloadJson(name, obj) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
    a.download = name; (sh.querySelector('.p') || document.body).appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  async function putState(key, data) {
    await sb('PATCH', 'app_state?key=eq.' + encodeURIComponent(key), { data, updated_at: new Date().toISOString() }, 'return=minimal');
  }
  async function removeSelected(imp) {
    const ids = [...sh.querySelectorAll('[data-del]:checked')].map(i => i.dataset.del);
    if (!ids.length) { $('#msg').innerHTML = '<p class="muted">Vink eerst spelers aan.</p>'; return; }
    const namen = imp.ontbreekt.filter(o => ids.includes(o.id)).map(o => o.naam);
    const taken = ids.reduce((n, id) => n + ((imp.taken[id] || {}).totaal || 0), 0);
    $('#msg').innerHTML = `<p class="err"><b>${ids.length} speler(s) verwijderen</b> en ${taken} taak/taken leegmaken: ${esc(namen.join(', '))}.</p>
      <p><button class="dng" id="delok">Ja, verwijderen</button> <button id="delno">Annuleren</button></p>`;
    $('#delno').onclick = () => { $('#msg').innerHTML = ''; };
    $('#delok').onclick = async () => {
      setBusy(true); $('#del').disabled = true;
      try {
        cached = null;
        const data = await ensureState(); // vers inlezen vlak voor het schrijven
        const plan = planRemovePlayers(data, ids);
        if (!plan.verwijderd) throw new Error('Geen van deze spelers gevonden (al verwijderd of in de poule)');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        downloadJson('taakplanner-backup-verwijderd-' + stamp + '.json', { verwijderd_op: new Date().toISOString(), ...plan.backup, vorige: { spelers: data.spelers, indeling: data.indeling, tellingen: data.tellingen } });
        // Volgorde: eerst taken leeg, dan pas spelers weg, zodat er nooit taken naar een onbekende speler wijzen.
        await putState('indeling', plan.indeling);
        await putState('tellingen', plan.tellingen);
        await putState('spelers', plan.spelers);
        log('Verwijderd: ' + plan.verwijderd + ' speler(s), ' + plan.taken + ' taak/taken leeggemaakt' + (plan.overgeslagen.length ? ', ' + plan.overgeslagen.length + ' overgeslagen (poule)' : ''));
        imp.ontbreekt = imp.ontbreekt.filter(o => !plan.backup.spelers.some(p => p.id === o.id));
        cached = null; setBusy(false); renderImport();
        $('#msg').innerHTML = `<p>${plan.verwijderd} speler(s) verwijderd en ${plan.taken} taak/taken leeggemaakt in de taakplanner. Draai daarna de Officials-sync voor de betrokken weken om basketball.nl bij te werken.</p>`;
      } catch (e) { fail(e); }
    };
  }

  tokenStatus = st => {
    const el = $('#ses'); if (!el) return;
    if (st === true) { el.className = 'ses ok'; el.textContent = 'sessie ok'; log('Clubbeheer-sessie opgevangen'); }
    else if (st === false) { el.className = 'ses bad'; el.textContent = 'geen sessie'; }
    else { el.className = 'ses'; el.textContent = 'sessie\u2026'; if (st) log(st); }
  };
  if (TOKEN) tokenStatus(true);
  plannerStatus = ok => {
    const el = $('#pls'); if (!el) return;
    el.className = ok ? 'ses ok' : 'ses bad'; el.textContent = ok ? 'planner ok' : 'planner: niet ingelogd';
    if (ok) log('Ingelogd bij de taakplanner');
  };
  root.__zoebasSync = { show() { attach(); host.style.display = ''; } };
  render();
  ensureToken().catch(e => log(e.message));
})(typeof window !== 'undefined' ? window : globalThis);
