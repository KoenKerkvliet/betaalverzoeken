import { euro } from './supabaseClient.js';
import { MAANDEN, MAANDEN_KORT, MAANDEN_TEKST } from './config.js';
import {
  getSchooljaren,
  getInstellingen,
  getGroepen,
  getTsoDagen,
  upsertTsoDagen,
  upsertTsoDagenBulk,
  getLeerlingen,
  setLeergeld,
  getBetalingenPerMaand,
  getOvergemaakt,
  updateOvergemaakt,
  deleteOvergemaakt,
  getOpenstaand,
  getNotitieLeerlingen,
} from './data.js';
import { parseBedrag, normaliseer, BETALERS, viaLeergeld } from './util.js';
import { decryptText, isUnlocked } from './crypto.js';
import { getHuidigSchooljaar } from './state.js';

function pseudoniem(v, a) {
  const kern = (a || '').trim().split(/\s+/).pop();
  return kern ? `${v} ${kern[0].toUpperCase()}.` : v;
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// Deelt de groepen op in blokken die in de praktijk hetzelfde aantal TSO-dagen
// hebben: jaargroep 1 apart, jaargroep 2 t/m 8 samen. Groepen zonder cijfer in
// de naam vormen een eigen blok, zodat ze nooit stilzwijgend meegevuld worden.
// Wordt gebruikt door de "hele maand invullen"-popup en de verzoek-aantallen.
function groepBlokken(groepen) {
  const blokken = new Map();
  for (const g of groepen) {
    const jaar = Number((String(g.naam).match(/\d+/) || [])[0]);
    const sleutel = !jaar ? 'overig' : jaar === 1 ? 'jaar1' : 'rest';
    if (!blokken.has(sleutel)) blokken.set(sleutel, []);
    blokken.get(sleutel).push(g);
  }
  return [...blokken.entries()].map(([sleutel, leden]) => ({
    sleutel,
    groepen: leden,
    label:
      leden.length === 1
        ? leden[0].naam
        : `${leden[0].naam} t/m ${leden[leden.length - 1].naam}`,
    // Bij een lang blok is de opsomming ruis; dan volstaat het aantal.
    namen: leden.length <= 6 ? leden.map((g) => g.naam).join(', ') : `${leden.length} groepen`,
  }));
}

// Krijgt deze leerling in maand M een betaalverzoek? Zelfde uitsluitingen als
// het Deelnemers TSO-rapport: leergeld, nog niet ingestroomd, uitgestroomd,
// regeling en uitgesloten maanden. De maandsleutels van regelingen zijn niet
// versleuteld, dus hiervoor hoeft niets ontsleuteld te worden.
function krijgtVerzoek(l, M) {
  if (l.leergeld) return false;
  if (l.instroom_maand && M < l.instroom_maand) return false;
  if (l.uitstroom_maand && M >= l.uitstroom_maand) return false;
  if (l.regelingen && Object.prototype.hasOwnProperty.call(l.regelingen, String(M))) return false;
  if ((l.uitgesloten_maanden || []).includes(M)) return false;
  return true;
}

const ENVELOP_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <rect x="2" y="4" width="20" height="16" rx="2" /><path d="m22 7-10 6L2 7" /></svg>`;

// Kalenderjaar van een schoolmaand: aug t/m dec (1..4) vallen in het beginjaar
// van het schooljaar ("2026-2027" → 2026), januari t/m juli in het jaar erna.
function kalenderjaar(schooljaarNaam, maand) {
  const start = Number((String(schooljaarNaam || '').match(/\d{4}/) || [])[0]);
  if (!start) return new Date().getFullYear();
  return maand <= 4 ? start : start + 1;
}

// "groep 1" of "groep 2-8", afgeleid van de jaargroepen in het blok.
function groepAanduiding(blok) {
  const jaren = blok.groepen
    .map((g) => Number((String(g.naam).match(/\d+/) || [])[0]))
    .filter(Boolean);
  if (!jaren.length) return `groep ${blok.label}`;
  const min = Math.min(...jaren);
  const max = Math.max(...jaren);
  return min === max ? `groep ${min}` : `groep ${min}-${max}`;
}

// Vult het sjabloon van de betaalverzoek-tekst in. Plaatshouders: {jaar},
// {maand}, {groep}, {dagen}, {bedrag}. Harde spaties uit de euro-notatie
// worden gewone spaties, zodat de tekst overal netjes plakt.
function vulBetaalverzoekTekst(sjabloon, { jaar, maand, groep, dagen, bedrag }) {
  return sjabloon
    .replaceAll('{jaar}', String(jaar))
    .replaceAll('{groep}', groep)
    .replaceAll('{maand}', MAANDEN_TEKST[maand - 1])
    .replaceAll('{dagen}', String(dagen))
    .replaceAll('{bedrag}', euro.format(bedrag).replace(/[\u00a0\u202f]/g, ' '));
}

async function kopieerNaarKlembord(tekst) {
  try {
    await navigator.clipboard.writeText(tekst);
  } catch {
    // Terugval voor browsers die de Clipboard API weigeren.
    const ta = document.createElement('textarea');
    ta.value = tekst;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const gelukt = document.execCommand('copy');
    ta.remove();
    if (!gelukt) throw new Error('Kopiëren naar het klembord mislukt');
  }
}

// Eén regel in het uitklap-popupje van "Overgemaakt".
function ogRijHtml(e) {
  return `<div class="og-rij" data-id="${e.id}">
    <span class="og-euro">€</span>
    <input type="text" class="og-bedrag-input" inputmode="decimal" value="${String(e.bedrag).replace('.', ',')}" />
    <input type="text" class="og-opm-input" placeholder="opmerking" value="${escapeHtml(e.opmerking || '')}" />
    <button type="button" class="og-del mini-x" title="Verwijderen">✕</button>
  </div>`;
}

function openstaandRijenHtml(rijen, totaal) {
  if (!rijen.length) {
    return `<tr><td colspan="4" class="muted" style="padding:12px">Geen openstaande bedragen — iedereen heeft betaald. 🎉</td></tr>`;
  }
  const body = rijen
    .map((r) => {
      const maanden = (r.posten || [])
        .map((p) => `${MAANDEN[p.maand - 1]} (${euro.format(Number(p.bedrag))})`)
        .join(', ');
      return `
      <tr>
        <td>${escapeHtml(pseudoniem(r.leerling.voornaam, r.leerling.achternaam))}</td>
        <td>${escapeHtml(r.groep)}</td>
        <td>${maanden}</td>
        <td class="openstaand-bedrag">${euro.format(Number(r.totaal))}</td>
      </tr>`;
    })
    .join('');
  return `${body}
    <tr class="openstaand-totaalrij">
      <td colspan="3">Totaal openstaand · ${rijen.length} leerling(en)</td>
      <td class="openstaand-bedrag">${euro.format(totaal)}</td>
    </tr>`;
}

function datumNL(d) {
  const [j, m, dag] = String(d || '').split('-');
  return dag && m && j ? `${dag}-${m}-${j}` : d || '';
}

function notitieLeerlingenHtml(rijen) {
  if (!rijen.length) {
    return `<tr><td colspan="4" class="muted" style="padding:12px">Nog geen notities aangemaakt.</td></tr>`;
  }
  return rijen
    .map(
      (r) => `
      <tr>
        <td><a href="#/groep/${r.groep_id}">${escapeHtml(
        pseudoniem(r.leerling.voornaam, r.leerling.achternaam)
      )}</a></td>
        <td>${escapeHtml(r.groep)}</td>
        <td>${r.aantal}</td>
        <td>${datumNL(r.laatste)}</td>
      </tr>`
    )
    .join('');
}

// Sortering van de Leergeld-tabel: kolom 'groep' (groepsvolgorde, dan naam) of
// 'naam', oplopend of aflopend. Keuze wordt onthouden in localStorage.
const LEERGELD_SORTERING = 'leergeld_sortering';

function leesLeergeldSortering() {
  try {
    const s = JSON.parse(localStorage.getItem(LEERGELD_SORTERING) || 'null');
    if (s && ['groep', 'naam'].includes(s.kolom) && [1, -1].includes(s.richting)) return s;
  } catch {
    /* ongeldige waarde: standaard gebruiken */
  }
  return { kolom: 'groep', richting: 1 };
}

function bewaarLeergeldSortering(s) {
  try {
    localStorage.setItem(LEERGELD_SORTERING, JSON.stringify(s));
  } catch {
    /* niet kritisch */
  }
}

function leergeldKopHtml(kolom, label, sortering) {
  const actief = sortering.kolom === kolom;
  const pijl = actief ? (sortering.richting === 1 ? '▲' : '▼') : '';
  const aria = actief ? (sortering.richting === 1 ? 'ascending' : 'descending') : 'none';
  return `<th aria-sort="${aria}"><button type="button" class="sorteer-kop${
    actief ? ' actief' : ''
  }" data-sorteer="${kolom}">${label}<span class="sorteer-pijl">${pijl}</span></button></th>`;
}

function leergeldRijenHtml(leerlingen, groepNaam, groepJaarTotaal, groepVolgorde, sortering) {
  const opNaam = (x, y) =>
    x.voornaam.localeCompare(y.voornaam, 'nl') || x.achternaam.localeCompare(y.achternaam, 'nl');
  const opGroep = (x, y) =>
    (groepVolgorde.get(x.groep_id) ?? 99) - (groepVolgorde.get(y.groep_id) ?? 99);
  const gekoppeld = leerlingen
    .filter((l) => l.leergeld)
    .sort((x, y) =>
      sortering.kolom === 'groep'
        ? sortering.richting * opGroep(x, y) || opNaam(x, y)
        : sortering.richting * opNaam(x, y)
    );
  if (!gekoppeld.length) {
    return `<tr><td colspan="5" class="muted" style="padding:12px">Nog geen leerlingen gekoppeld. Zoek hierboven een leerling om te koppelen.</td></tr>`;
  }
  return gekoppeld
    .map((l) => {
      const bedrag = l.leergeld_bedrag != null ? Number(l.leergeld_bedrag) : groepJaarTotaal(l.groep_id);
      return `
      <tr data-id="${l.id}">
        <td>${escapeHtml(pseudoniem(l.voornaam, l.achternaam))}</td>
        <td>${escapeHtml(groepNaam.get(l.groep_id) || '')}</td>
        <td><select class="betaler-select" data-id="${l.id}" aria-label="Betaler">${BETALERS.map(
          (b) => `<option value="${b.waarde}"${(l.betaler || 'leergeld') === b.waarde ? ' selected' : ''}>${b.label}</option>`
        ).join('')}</select></td>
        <td class="leergeld-bedrag">€ <input type="number" min="0" step="0.01"
              class="leergeld-bedrag-input" data-id="${l.id}" value="${bedrag.toFixed(2)}" /></td>
        <td><button class="mini-x" data-ontkoppel="${l.id}" title="Ontkoppelen">✕</button></td>
      </tr>`;
    })
    .join('');
}

const OPSLAG_SLEUTEL = 'overzicht_ingeklapte_maanden';

function leesIngeklapt() {
  try {
    return new Set(JSON.parse(localStorage.getItem(OPSLAG_SLEUTEL) || '[]'));
  } catch {
    return new Set();
  }
}

function bewaarIngeklapt(set) {
  localStorage.setItem(OPSLAG_SLEUTEL, JSON.stringify([...set]));
}

function leergeldIngeklapt() {
  return localStorage.getItem('leergeld_ingeklapt') === '1';
}
function setLeergeldIngeklapt(v) {
  localStorage.setItem('leergeld_ingeklapt', v ? '1' : '0');
}

export async function renderOverzicht(root) {
  const schooljaar = getHuidigSchooljaar();
  const dagprijs = Number(schooljaar?.tso_dagprijs) || 0;
  const groepen = schooljaar ? await getGroepen(schooljaar.id) : [];
  const dagen = await getTsoDagen(groepen.map((g) => g.id));
  const { betaalverzoek_tekst: betaalverzoekTekst } = await getInstellingen();

  // Snelle opzoektabel: "groepId:maand" -> aantal dagen
  const kaart = new Map();
  for (const d of dagen) kaart.set(`${d.groep_id}:${d.maand}`, d.dagen);

  if (groepen.length === 0) {
    root.innerHTML = `
      <header class="page-head">
        <h1>Overzicht</h1>
        <p class="muted">${schooljaar ? 'Schooljaar ' + schooljaar.naam : 'Nog geen schooljaar'}</p>
      </header>
      <div class="empty-state">
        <p>Er zijn nog geen groepen voor dit schooljaar. Ga naar
        <a href="#/import">Importeren</a> om een EDEX-bestand in te lezen.</p>
      </div>`;
    return;
  }

  // Jaartotaal (bedrag) per groep, gebruikt in de Leergeld-sectie.
  const groepNaam = new Map(groepen.map((g) => [g.id, g.naam]));
  const groepVolgorde = new Map(groepen.map((g) => [g.id, g.volgorde]));
  const leergeldSortering = leesLeergeldSortering();
  function groepJaarTotaal(gid) {
    let t = 0;
    for (let m = 1; m <= MAANDEN.length; m++) {
      const v = kaart.get(`${gid}:${m}`);
      if (v != null && v !== '') t += Number(v) * dagprijs;
    }
    return t;
  }

  const leerlingRijen = await getLeerlingen(groepen.map((g) => g.id));

  // Aantal betaalverzoeken per groep per maand ("groepId:maand" -> aantal).
  const verzoekTelling = new Map();
  for (const l of leerlingRijen) {
    for (let m = 1; m <= MAANDEN.length; m++) {
      if (!krijgtVerzoek(l, m)) continue;
      const sleutel = `${l.groep_id}:${m}`;
      verzoekTelling.set(sleutel, (verzoekTelling.get(sleutel) || 0) + 1);
    }
  }

  // Alle leerlingen van dit schooljaar ontsleutelen (voor zoeken/koppelen).
  const alleLeerlingen = [];
  if (isUnlocked()) {
    for (const r of leerlingRijen) {
      let v = '⚠︎ onleesbaar';
      let a = '';
      try {
        ({ v, a } = JSON.parse(await decryptText(r.enc_naam, r.iv)));
      } catch {
        /* onleesbaar */
      }
      alleLeerlingen.push({
        id: r.id,
        voornaam: v,
        achternaam: a,
        groep_id: r.groep_id,
        leergeld: r.leergeld,
        leergeld_bedrag: r.leergeld_bedrag,
        betaler: r.betaler,
      });
    }
  }

  // Schoolbreed binnengekomen per maand (server-side opgeteld).
  const schoolMaand = {};
  let schoolTotaal = 0;
  for (const r of await getBetalingenPerMaand(schooljaar.id)) {
    schoolMaand[r.maand] = Number(r.totaal);
    schoolTotaal += Number(r.totaal);
  }

  // "Overgemaakt"-betalingen als lijst per maand (kan meerdere per maand zijn).
  const overgemaaktPerMaand = {};
  for (const o of await getOvergemaakt(schooljaar.id)) (overgemaaktPerMaand[o.maand] ||= []).push(o);
  const overgemaaktSom = (maand) =>
    (overgemaaktPerMaand[maand] || []).reduce((a, e) => a + Number(e.bedrag), 0);
  const overgemaaktTotaal = () =>
    Object.keys(overgemaaktPerMaand).reduce((a, m) => a + overgemaaktSom(Number(m)), 0);

  // Openstaand: leerlingen met €0,00-maanden, met de ontsleutelde namen.
  const naamMap = new Map(alleLeerlingen.map((l) => [l.id, l]));
  const openstaandRaw = await getOpenstaand(schooljaar.id);
  const openstaandRijen = openstaandRaw
    .map((r) => ({ ...r, leerling: naamMap.get(r.leerling_id) }))
    .filter((r) => r.leerling)
    .sort(
      (a, b) =>
        a.volgorde - b.volgorde || a.leerling.voornaam.localeCompare(b.leerling.voornaam, 'nl')
    );
  const openstaandTotaal = openstaandRijen.reduce((s, r) => s + Number(r.totaal), 0);

  // Percentage niet-betaalde maanden t.o.v. de uitgezette verzoeken (alleen maanden
  // waarvan betalingen zijn geïmporteerd).
  const uitgezetteMaanden = Object.keys(schoolMaand).map(Number);
  let uitgezetAantal = 0;
  for (const g of groepen) {
    for (const m of uitgezetteMaanden) {
      if (kaart.get(`${g.id}:${m}`) === 0) continue;
      uitgezetAantal += verzoekTelling.get(`${g.id}:${m}`) || 0;
    }
  }
  const nietBetaaldAantal = openstaandRaw.reduce((s, r) => s + (r.posten?.length || 0), 0);
  const openstaandPct = uitgezetAantal ? (nietBetaaldAantal / uitgezetAantal) * 100 : 0;
  const openstaandPctTekst = `${openstaandPct.toLocaleString('nl-NL', { maximumFractionDigits: 1 })}%`;

  // Leerlingen met notities (met ontsleutelde namen).
  const notitieLeerlingRijen = (await getNotitieLeerlingen(schooljaar.id))
    .map((r) => ({ ...r, leerling: naamMap.get(r.leerling_id) }))
    .filter((r) => r.leerling)
    .sort(
      (a, b) =>
        a.volgorde - b.volgorde || a.leerling.voornaam.localeCompare(b.leerling.voornaam, 'nl')
    );

  const ingeklapt = leesIngeklapt();
  const blokken = groepBlokken(groepen);

  // Betaalverzoeken per blok in een maand. Een groep met expliciet 0 TSO-dagen
  // krijgt die maand geen verzoek; een lege cel telt wel mee (nog niet ingevuld).
  function verzoekenVoor(blok, maand) {
    let totaal = 0;
    const delen = [];
    for (const g of blok.groepen) {
      if (kaart.get(`${g.id}:${maand}`) === 0) {
        delen.push(`${g.naam}: geen TSO`);
        continue;
      }
      const n = verzoekTelling.get(`${g.id}:${maand}`) || 0;
      totaal += n;
      delen.push(`${g.naam}: ${n}`);
    }
    return { totaal, titel: delen.join(' · ') };
  }

  const verzoekRijen = blokken
    .map(
      (b) => `
      <tr class="verzoek-rij">
        <th class="groep-cel verzoek-label" scope="row"
            title="Leerlingen die deze maand een betaalverzoek moeten krijgen (zonder leergeld, regelingen, uitgesloten, nog niet ingestroomd en uitgestroomd)">Verzoeken ${escapeHtml(b.label)}</th>
        ${MAANDEN.map((_, i) => {
          const maand = i + 1;
          const dicht = ingeklapt.has(maand) ? ' ingeklapt' : '';
          const { totaal, titel } = verzoekenVoor(b, maand);
          return `<td class="cel verzoek-cel${dicht}" data-col="${maand}" data-blok="${b.sleutel}"
                      title="${escapeHtml(titel)}">
                    <span class="cel-inhoud">
                      <button type="button" class="verzoek-mail" data-blok="${b.sleutel}" data-maand="${maand}"
                              title="Betaalverzoek-tekst kopiëren"
                              aria-label="Betaalverzoek-tekst ${escapeHtml(b.label)} ${MAANDEN[i]} kopiëren">${ENVELOP_SVG}</button>
                      <span class="verzoek-aantal">${totaal}</span>
                    </span>
                  </td>`;
        }).join('')}
        <td class="totaal-cel"></td>
      </tr>`
    )
    .join('');

  // Kolomkoppen — klikbaar om in/uit te klappen
  const maandKoppen = MAANDEN.map((m, i) => {
    const maand = i + 1;
    const dicht = ingeklapt.has(maand) ? ' ingeklapt' : '';
    return `
      <th class="maand${dicht}" data-col="${maand}">
        <div class="maand-inhoud">
          <button type="button" class="maand-vul" data-vul="${maand}"
                  title="Alle groepen in één keer invullen"
                  aria-label="${m}: alle groepen in één keer invullen">↓</button>
          <button class="maand-kop" data-col="${maand}"
                  title="Klik om in of uit te klappen">
            <span class="maand-vol">${m}</span>
            <span class="maand-kort">${MAANDEN_KORT[i]}</span>
          </button>
        </div>
      </th>`;
  }).join('');

  // Rijen
  const rijen = groepen
    .map((g, rij) => {
      const cellen = MAANDEN.map((_, i) => {
        const maand = i + 1;
        const waarde = kaart.get(`${g.id}:${maand}`) ?? '';
        const dicht = ingeklapt.has(maand) ? ' ingeklapt' : '';
        return `
          <td class="cel${dicht}" data-col="${maand}">
            <div class="cel-inhoud">
              <input class="dagen-input" type="number" min="0" step="1"
                     inputmode="numeric"
                     value="${waarde}"
                     data-groep="${g.id}" data-maand="${maand}" data-rij="${rij}"
                     aria-label="${g.naam} — ${MAANDEN[i]}" />
              <span class="bedrag" data-groep="${g.id}" data-maand="${maand}">
                ${waarde === '' ? '—' : euro.format(Number(waarde) * dagprijs)}
              </span>
            </div>
          </td>`;
      }).join('');

      return `
        <tr>
          <th class="groep-cel" scope="row">
            <a class="groep-link" href="#/groep/${g.id}">${g.naam}</a>
          </th>
          ${cellen}
          <td class="totaal-cel" data-groep-totaal="${g.id}">€ 0,00</td>
        </tr>`;
    })
    .join('');

  root.innerHTML = `
    <header class="page-head">
      <h1>Overzicht</h1>
      <p class="muted">Schooljaar ${schooljaar.naam} · €${dagprijs
    .toFixed(2)
    .replace('.', ',')} per TSO-dag · vul per groep en maand het aantal TSO-dagen in</p>
    </header>

    <div class="tabel-wrap">
      <table class="overzicht-tabel">
        <thead>
          ${verzoekRijen}
          <tr>
            <th class="hoek">Groep</th>
            ${maandKoppen}
            <th class="totaal-kop">Totaal</th>
          </tr>
        </thead>
        <tbody>
          ${rijen}
        </tbody>
        <tfoot>
          <tr class="school-totaal-rij">
            <th class="groep-cel totaal-label" scope="row">Binnengekomen</th>
            ${MAANDEN.map((_, i) => {
              const maand = i + 1;
              const dicht = ingeklapt.has(maand) ? ' ingeklapt' : '';
              const t = schoolMaand[maand];
              return `<td class="cel bedrag-cel${dicht}" data-col="${maand}">
                <span class="cel-inhoud">${t ? euro.format(t) : '<span class="leeg">—</span>'}</span>
              </td>`;
            }).join('')}
            <td class="totaal-cel">${euro.format(schoolTotaal)}</td>
          </tr>
          <tr class="overgemaakt-rij">
            <th class="groep-cel totaal-label" scope="row">Overgemaakt</th>
            ${MAANDEN.map((_, i) => {
              const maand = i + 1;
              const dicht = ingeklapt.has(maand) ? ' ingeklapt' : '';
              const heeft = (overgemaaktPerMaand[maand] || []).length > 0;
              const inhoud = heeft
                ? `<button type="button" class="og-bedrag" data-maand="${maand}">${euro.format(
                    overgemaaktSom(maand)
                  )}</button>`
                : '<span class="leeg">—</span>';
              return `<td class="cel bedrag-cel${dicht}" data-col="${maand}"><span class="cel-inhoud">${inhoud}</span></td>`;
            }).join('')}
            <td class="totaal-cel" id="overgemaakt-totaal">${euro.format(overgemaaktTotaal())}</td>
          </tr>
        </tfoot>
      </table>
    </div>
    <p id="save-status" class="save-status" aria-live="polite"></p>

    <section class="kaart breed-sectie leergeld-sectie">
      <div role="button" tabindex="0" class="sectie-kop${leergeldIngeklapt() ? ' dicht' : ''}" id="leergeld-kop">
        <span class="sectie-kop-titel">
          <h2 title="${leerlingRijen.filter(viaLeergeld).length} via Leergeld, ${
            leerlingRijen.filter((r) => r.leergeld && !viaLeergeld(r)).length
          } via bewindvoerder">Leergeld &amp; bewindvoerder (${leerlingRijen.filter((r) => r.leergeld).length})</h2>
          <button type="button" class="sectie-instellingen" id="leergeld-instellingen"
                  title="Instellingen" aria-label="Leergeld-instellingen">⚙︎</button>
        </span>
        <span class="chevron">▾</span>
      </div>
      <div class="sectie-body" id="leergeld-inhoud"${leergeldIngeklapt() ? ' hidden' : ''}>
        <p class="muted">Leerlingen waarvan de ouders niet zelf betalen: Stichting Leergeld of een bewindvoerder vergoedt de kosten. Kies per leerling wie betaalt. Zij doen niet mee met de maandelijkse betalingen en staan op de groepspagina zacht oranje gemarkeerd.</p>

        <div class="leergeld-zoek">
          <input type="text" id="leergeld-zoek" placeholder="Zoek een leerling om te koppelen…" autocomplete="off" />
          <div class="zoek-resultaten" id="zoek-resultaten" hidden></div>
        </div>

        <table class="import-tabel leergeld-tabel">
          <thead><tr id="leergeld-koppen">${leergeldKopHtml('naam', 'Naam', leergeldSortering)}${leergeldKopHtml(
            'groep',
            'Groep',
            leergeldSortering
          )}<th>Betaler</th><th>Bedrag</th><th></th></tr></thead>
          <tbody id="leergeld-body">${leergeldRijenHtml(
            alleLeerlingen,
            groepNaam,
            groepJaarTotaal,
            groepVolgorde,
            leergeldSortering
          )}</tbody>
        </table>
      </div>
    </section>

    <section class="kaart breed-sectie">
      <h2 title="${nietBetaaldAantal} niet betaald van ${uitgezetAantal} uitgezette verzoeken">Openstaand (${openstaandPctTekst})</h2>
      <p class="muted">Leerlingen met maanden op €0,00: uitgevraagd, niets binnengekomen. Het bedrag is wat het had moeten zijn (TSO-dagen × dagprijs). Lege maanden en deelbetalingen tellen niet mee; leergeld, regelingen en uitgesloten/vóór-instroom-maanden ook niet.</p>
      <table class="import-tabel openstaand-tabel">
        <thead><tr><th>Naam</th><th>Groep</th><th>Niet betaald</th><th>Openstaand</th></tr></thead>
        <tbody>${openstaandRijenHtml(openstaandRijen, openstaandTotaal)}</tbody>
      </table>
    </section>

    <section class="kaart breed-sectie">
      <h2>Notities</h2>
      <p class="muted">Leerlingen waarbij een notitie/logboek is aangemaakt. Klik op de naam om naar de groep te gaan.</p>
      <table class="import-tabel">
        <thead><tr><th>Naam</th><th>Groep</th><th>Notities</th><th>Laatste</th></tr></thead>
        <tbody>${notitieLeerlingenHtml(notitieLeerlingRijen)}</tbody>
      </table>
    </section>
  `;

  // --- Interactie ---------------------------------------------------------

  const status = root.querySelector('#save-status');
  let statusTimer = null;
  function meldOpgeslagen(tekst) {
    status.textContent = tekst || 'Opgeslagen ✓';
    status.classList.remove('fout');
    status.classList.add('zichtbaar');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => status.classList.remove('zichtbaar'), tekst ? 3500 : 1500);
  }

  function herbereken() {
    let eindtotaal = 0;
    for (const g of groepen) {
      let groepTotaal = 0;
      for (let i = 1; i <= MAANDEN.length; i++) {
        const v = kaart.get(`${g.id}:${i}`);
        if (v != null && v !== '') groepTotaal += Number(v) * dagprijs;
      }
      const cel = root.querySelector(`[data-groep-totaal="${g.id}"]`);
      if (cel) cel.textContent = euro.format(groepTotaal);
      eindtotaal += groepTotaal;
    }

    // Verzoek-aantallen volgen de TSO-dagen (0 dagen = geen verzoek).
    for (const b of blokken) {
      for (let m = 1; m <= MAANDEN.length; m++) {
        const cel = root.querySelector(`.verzoek-cel[data-blok="${b.sleutel}"][data-col="${m}"]`);
        if (!cel) continue;
        const { totaal, titel } = verzoekenVoor(b, m);
        cel.title = titel;
        cel.querySelector('.verzoek-aantal').textContent = totaal;
      }
    }
  }
  herbereken();

  function meldFout(tekst) {
    status.textContent = tekst;
    status.classList.add('zichtbaar', 'fout');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => status.classList.remove('zichtbaar', 'fout'), 5000);
  }

  // --- Envelop: betaalverzoek-tekst van een blok + maand kopiëren ----------
  // De dagen moeten binnen het blok gelijk zijn, anders klopt de tekst niet
  // voor alle ouders. Groepen met 0 dagen (geen TSO) en lege cellen tellen
  // daarbij niet mee.
  root.querySelectorAll('.verzoek-mail').forEach((knop) => {
    knop.addEventListener('click', async (e) => {
      e.stopPropagation();
      const blok = blokken.find((b) => b.sleutel === knop.dataset.blok);
      const maand = Number(knop.dataset.maand);
      const label = `${blok.label} · ${MAANDEN[maand - 1]}`;

      if (!(betaalverzoekTekst || '').trim()) {
        meldFout('Stel eerst de betaalverzoek-tekst in bij Instellingen.');
        return;
      }
      const perGroep = blok.groepen
        .map((g) => ({ naam: g.naam, dagen: kaart.get(`${g.id}:${maand}`) }))
        .filter((x) => x.dagen != null && x.dagen !== '' && Number(x.dagen) > 0);
      const verschillend = [...new Set(perGroep.map((x) => Number(x.dagen)))];
      if (!verschillend.length) {
        meldFout(`${label}: vul eerst het aantal TSO-dagen in.`);
        return;
      }
      if (verschillend.length > 1) {
        meldFout(
          `${label}: niet alle groepen hebben evenveel TSO-dagen (${perGroep
            .map((x) => `${x.naam}: ${x.dagen}`)
            .join(', ')}). Kopieer de tekst per groep handmatig.`
        );
        return;
      }

      const dagenNum = verschillend[0];
      const tekst = vulBetaalverzoekTekst(betaalverzoekTekst, {
        jaar: kalenderjaar(schooljaar.naam, maand),
        maand,
        groep: groepAanduiding(blok),
        dagen: dagenNum,
        bedrag: dagenNum * dagprijs,
      });
      try {
        await kopieerNaarKlembord(tekst);
        knop.classList.add('gekopieerd');
        setTimeout(() => knop.classList.remove('gekopieerd'), 1500);
        meldOpgeslagen(`Tekst voor ${label} gekopieerd ✓`);
      } catch (err) {
        console.error(err);
        meldFout('Kopiëren naar het klembord mislukt.');
      }
    });
  });

  // Debounced opslaan per cel.
  const timers = new Map();

  root.querySelectorAll('.dagen-input').forEach((input) => {
    input.addEventListener('input', () => {
      const groep = input.dataset.groep;
      const maand = Number(input.dataset.maand);
      const ruw = input.value.trim();
      const bedragEl = root.querySelector(
        `.bedrag[data-groep="${groep}"][data-maand="${maand}"]`
      );

      if (ruw === '') {
        kaart.delete(`${groep}:${maand}`);
        bedragEl.textContent = '—';
      } else {
        const dagenNum = Math.max(0, Math.floor(Number(ruw) || 0));
        kaart.set(`${groep}:${maand}`, dagenNum);
        bedragEl.textContent = euro.format(dagenNum * dagprijs);
      }
      herbereken();

      const sleutel = `${groep}:${maand}`;
      clearTimeout(timers.get(sleutel));
      timers.set(
        sleutel,
        setTimeout(async () => {
          const dagenNum = ruw === '' ? 0 : Math.max(0, Math.floor(Number(ruw) || 0));
          try {
            await upsertTsoDagen(groep, maand, dagenNum);
            meldOpgeslagen();
          } catch (e) {
            console.error(e);
            status.textContent = 'Opslaan mislukt — probeer opnieuw';
            status.classList.add('zichtbaar', 'fout');
          }
        }, 500)
      );
    });

    // Tab gaat kolomsgewijs (naar beneden) i.p.v. rijsgewijs.
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const rij = Number(input.dataset.rij);
      const kol = Number(input.dataset.maand);
      const zoek = (r, k) => root.querySelector(`.dagen-input[data-rij="${r}"][data-maand="${k}"]`);
      const zichtbaar = (k) => !ingeklapt.has(k);
      let target = null;

      if (e.shiftKey) {
        if (rij > 0) {
          target = zoek(rij - 1, kol);
        } else {
          let k = kol - 1;
          while (k >= 1 && !zichtbaar(k)) k--;
          if (k >= 1) target = zoek(groepen.length - 1, k);
        }
      } else {
        if (rij < groepen.length - 1) {
          target = zoek(rij + 1, kol);
        } else {
          let k = kol + 1;
          while (k <= MAANDEN.length && !zichtbaar(k)) k++;
          if (k <= MAANDEN.length) target = zoek(0, k);
        }
      }

      if (target) {
        e.preventDefault();
        target.focus();
        target.select();
      }
    });
  });

  // In/uitklappen van maandkolommen (staat onthouden in localStorage).
  root.querySelectorAll('.maand-kop').forEach((knop) => {
    knop.addEventListener('click', () => {
      const maand = Number(knop.dataset.col);
      const nuDicht = ingeklapt.has(maand);
      if (nuDicht) ingeklapt.delete(maand);
      else ingeklapt.add(maand);
      bewaarIngeklapt(ingeklapt);

      root
        .querySelectorAll(`[data-col="${maand}"]`)
        .forEach((el) => el.classList.toggle('ingeklapt', !nuDicht));
    });
  });

  // --- Hele maand in één keer invullen ------------------------------------
  // Per maand één getal per groepsblok (1a t/m 1c, 2a t/m 8b). Cellen die al
  // een waarde hebben blijven staan, tenzij je expliciet kiest ze te
  // overschrijven.

  function zetCel(groepId, maand, dagenNum) {
    kaart.set(`${groepId}:${maand}`, dagenNum);
    clearTimeout(timers.get(`${groepId}:${maand}`)); // geen late losse save eroverheen
    const input = root.querySelector(
      `.dagen-input[data-groep="${groepId}"][data-maand="${maand}"]`
    );
    if (input) input.value = String(dagenNum);
    const bedragEl = root.querySelector(`.bedrag[data-groep="${groepId}"][data-maand="${maand}"]`);
    if (bedragEl) bedragEl.textContent = euro.format(dagenNum * dagprijs);
  }

  function openVulModal(maand) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-card vul-card">
        <div class="modal-kop">
          <h2>TSO-dagen · ${MAANDEN[maand - 1]}</h2>
          <button type="button" class="modal-x" aria-label="Sluiten">✕</button>
        </div>
        <p class="muted" style="margin-top:0">Vul per blok het aantal TSO-dagen in; leeg laten slaat dat blok over. Wat al ingevuld is, blijft staan — een uitzondering pas je daarna gewoon in de tabel aan.</p>
        <form id="vul-form">
          ${blokken
            .map((b) => {
              const leeg = b.groepen.filter((g) => !kaart.has(`${g.id}:${maand}`)).length;
              const gevuld = b.groepen.length - leeg;
              return `
              <div class="vul-rij">
                <label for="vul-${b.sleutel}">
                  <span class="vul-label">${escapeHtml(b.label)}</span>
                  <span class="vul-sub muted">${escapeHtml(b.namen)} · ${
                gevuld ? `${leeg} leeg, ${gevuld} al ingevuld` : 'nog niets ingevuld'
              }</span>
                </label>
                <input type="number" min="0" step="1" inputmode="numeric"
                       id="vul-${b.sleutel}" data-blok="${b.sleutel}" placeholder="—" />
              </div>`;
            })
            .join('')}
          <label class="vul-overschrijf">
            <input type="checkbox" id="vul-overschrijf" />
            Ook cellen die al een waarde hebben overschrijven
          </label>
          <p id="vul-msg" class="msg"></p>
          <div class="modal-acties">
            <button type="submit" class="btn btn-primary">Invullen</button>
            <button type="button" class="btn btn-ghost" id="vul-annuleer">Annuleren</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(overlay);

    const sluit = () => overlay.remove();
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) sluit();
    });
    overlay.querySelector('.modal-x').addEventListener('click', sluit);
    overlay.querySelector('#vul-annuleer').addEventListener('click', sluit);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') sluit();
    });

    const msg = overlay.querySelector('#vul-msg');
    overlay.querySelector('#vul-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const overschrijf = overlay.querySelector('#vul-overschrijf').checked;
      const teSchrijven = [];
      let behouden = 0;

      for (const b of blokken) {
        const veld = overlay.querySelector(`input[data-blok="${b.sleutel}"]`);
        const ruw = veld.value.trim();
        if (ruw === '') continue;
        const dagenNum = Math.max(0, Math.floor(Number(ruw) || 0));
        for (const g of b.groepen) {
          const heeftWaarde = kaart.has(`${g.id}:${maand}`);
          if (heeftWaarde && !overschrijf) {
            behouden++;
            continue;
          }
          if (kaart.get(`${g.id}:${maand}`) === dagenNum) continue; // al goed
          teSchrijven.push({ groep_id: g.id, maand, dagen: dagenNum });
        }
      }

      if (!teSchrijven.length) {
        msg.className = 'msg info';
        msg.textContent = behouden
          ? `Niets gewijzigd — alle ${behouden} cel(len) hadden al een waarde.`
          : 'Vul minstens één blok in.';
        return;
      }

      const knop = overlay.querySelector('button[type="submit"]');
      knop.disabled = true;
      knop.textContent = 'Bezig…';
      try {
        await upsertTsoDagenBulk(teSchrijven);
      } catch (err) {
        console.error(err);
        msg.className = 'msg error';
        msg.textContent = 'Opslaan mislukt — probeer het opnieuw.';
        knop.disabled = false;
        knop.textContent = 'Invullen';
        return;
      }

      for (const r of teSchrijven) zetCel(r.groep_id, maand, r.dagen);
      herbereken();
      sluit();
      meldOpgeslagen(
        `${MAANDEN[maand - 1]}: ${teSchrijven.length} groep(en) ingevuld${
          behouden ? `, ${behouden} behouden` : ''
        } ✓`
      );
    });

    overlay.querySelector('#vul-form input[type="number"]')?.focus();
  }

  root.querySelectorAll('.maand-vul').forEach((knop) => {
    knop.addEventListener('click', (e) => {
      e.stopPropagation();
      openVulModal(Number(knop.dataset.vul));
    });
  });

  // --- Leergeld: in/uitklappen -------------------------------------------
  const lgKop = root.querySelector('#leergeld-kop');
  const lgInhoud = root.querySelector('#leergeld-inhoud');
  lgKop.addEventListener('keydown', (e) => {
    if (e.target === lgKop && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      lgKop.click();
    }
  });
  lgKop.addEventListener('click', (e) => {
    if (e.target.closest('#leergeld-instellingen')) return;
    const dicht = !lgInhoud.hidden;
    lgInhoud.hidden = dicht;
    lgKop.classList.toggle('dicht', dicht);
    setLeergeldIngeklapt(dicht);
  });

  // --- Leergeld: instellingen → vergelijk met vorig schooljaar -----------
  root.querySelector('#leergeld-instellingen').addEventListener('click', (e) => {
    e.stopPropagation();
    openLeergeldInstellingen();
  });

  function maakModal(html) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = html;
    document.body.appendChild(overlay);
    const sluit = () => overlay.remove();
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) sluit();
    });
    overlay.querySelector('.modal-x').addEventListener('click', sluit);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') sluit();
    });
    return { overlay, sluit };
  }

  function openLeergeldInstellingen() {
    const { overlay, sluit } = maakModal(`
      <div class="modal-card">
        <div class="modal-kop">
          <h2>Leergeld · instellingen</h2>
          <button type="button" class="modal-x" aria-label="Sluiten">✕</button>
        </div>
        <p class="muted">Welke kinderen hadden vorig schooljaar leergeld, en hoe staat het er nu voor?</p>
        <div class="modal-acties">
          <button type="button" class="btn btn-primary" id="lg-vergelijk">Vergelijk met vorig jaar</button>
        </div>
      </div>`);
    overlay.querySelector('#lg-vergelijk').addEventListener('click', () => {
      sluit();
      openLeergeldVergelijk();
    });
  }

  async function openLeergeldVergelijk() {
    const { overlay } = maakModal(`
      <div class="modal-card leergeld-vergelijk-card">
        <div class="modal-kop">
          <h2>Leergeld · vergelijk met vorig jaar</h2>
          <button type="button" class="modal-x" aria-label="Sluiten">✕</button>
        </div>
        <div id="lg-vergelijk-inhoud"><p class="muted">Laden…</p></div>
      </div>`);
    const inhoud = overlay.querySelector('#lg-vergelijk-inhoud');

    try {
      if (!isUnlocked()) {
        inhoud.innerHTML = '<p class="muted">Ontgrendel eerst de namen om te kunnen vergelijken.</p>';
        return;
      }
      // Vorig schooljaar = het eerstvolgende oudere schooljaar (op naam).
      const vorig = (await getSchooljaren())
        .filter((sj) => sj.naam < schooljaar.naam)
        .sort((a, b) => b.naam.localeCompare(a.naam))[0];
      if (!vorig) {
        inhoud.innerHTML = '<p class="muted">Er is geen vorig schooljaar om mee te vergelijken.</p>';
        return;
      }
      const vorigeGroepen = await getGroepen(vorig.id);
      const vorigeNaam = new Map(vorigeGroepen.map((g) => [g.id, g.naam]));
      const vorigeVolgorde = new Map(vorigeGroepen.map((g) => [g.id, g.volgorde]));
      const vorigeRijen = (await getLeerlingen(vorigeGroepen.map((g) => g.id))).filter(viaLeergeld);

      // Koppelen in stappen, van streng naar los. De namen komen per jaar uit
      // een aparte import, dus tussenvoegsels, roepnaam vs. voornamen of een
      // dubbele achternaam kunnen verschillen. Losse stappen tellen alleen bij
      // precies één kandidaat, en bij stap 3 en 4 moet de groep kloppen
      // (zelfde jaargroep of één hoger).
      const woorden = (s) => normaliseer(s).split(' ').filter(Boolean);
      const eerste = (s) => woorden(s)[0] || '';
      const kern = (s) => woorden(s).pop() || '';
      const jaar = (naam) => Number((String(naam).match(/\d+/) || [])[0]) || 0;
      const nuJaar = (l) => jaar(groepNaam.get(l.groep_id));
      const stappen = [
        (v, a) => (l) => normaliseer(`${l.voornaam} ${l.achternaam}`) === normaliseer(`${v} ${a}`),
        (v, a) => (l) => eerste(l.voornaam) === eerste(v) && kern(l.achternaam) === kern(a),
        (v, a, vj) => (l) =>
          eerste(l.voornaam) === eerste(v) &&
          kern(l.achternaam)[0] === kern(a)[0] &&
          [vj, vj + 1].includes(nuJaar(l)),
        (v, a, vj) => (l) => kern(l.achternaam) === kern(a) && [vj, vj + 1].includes(nuJaar(l)),
      ];
      const zoekNu = (v, a, vj) => {
        for (let i = 0; i < stappen.length; i++) {
          const kandidaten = alleLeerlingen.filter(stappen[i](v, a, vj));
          if (kandidaten.length === 1 || (i === 0 && kandidaten.length)) {
            return { leerling: kandidaten[0], los: i > 0 };
          }
        }
        return { leerling: null, los: false };
      };

      const nogSteeds = [];
      const nietMeer = [];
      for (const r of vorigeRijen) {
        let v = '⚠︎ onleesbaar';
        let a = '';
        try {
          ({ v, a } = JSON.parse(await decryptText(r.enc_naam, r.iv)));
        } catch {
          /* onleesbaar */
        }
        const vorigGroep = vorigeNaam.get(r.groep_id) || '';
        const { leerling: dezeKeer, los } = zoekNu(v, a, jaar(vorigGroep));
        const item = {
          naam: pseudoniem(v, a),
          los,
          // Bij een losse koppeling beide volledige namen tonen, ter controle.
          titel: los
            ? `Gekoppeld op een iets andere naam. Vorig jaar: ${v} ${a} · nu: ${dezeKeer.voornaam} ${dezeKeer.achternaam}`
            : '',
          vorigGroep,
          vorigVolgorde: vorigeVolgorde.get(r.groep_id) ?? 99,
          nuGroep: dezeKeer ? groepNaam.get(dezeKeer.groep_id) || '' : '',
          nuVolgorde: dezeKeer ? groepVolgorde.get(dezeKeer.groep_id) ?? 99 : 99,
          opSchool: !!dezeKeer,
        };
        (dezeKeer && viaLeergeld(dezeKeer) ? nogSteeds : nietMeer).push(item);
      }
      const opVolgorde = (k) => (x, y) => x[k] - y[k] || x.naam.localeCompare(y.naam, 'nl');
      nogSteeds.sort(opVolgorde('nuVolgorde'));
      // Eerst de kinderen die nog op school zitten (die kunnen het nog aanvragen).
      nietMeer.sort(
        (x, y) => Number(y.opSchool) - Number(x.opSchool) || opVolgorde('nuVolgorde')(x, y) || opVolgorde('vorigVolgorde')(x, y)
      );

      const tabel = (rijen, kolommen) =>
        rijen.length
          ? `<table class="import-tabel"><thead><tr>${kolommen
              .map((k) => `<th>${escapeHtml(k.kop)}</th>`)
              .join('')}</tr></thead><tbody>${rijen
              .map(
                (r) =>
                  `<tr${r.opSchool ? '' : ' class="lg-weg"'}${
                    r.titel ? ` title="${escapeHtml(r.titel)}"` : ''
                  }>${kolommen
                    .map(
                      (k, i) =>
                        `<td>${escapeHtml(k.waarde(r))}${
                          i === 0 && r.los ? ' <span class="lg-los">≈</span>' : ''
                        }</td>`
                    )
                    .join('')}</tr>`
              )
              .join('')}</tbody></table>`
          : '<p class="muted">Geen.</p>';

      const aanvragen = nietMeer.filter((r) => r.opSchool).length;
      inhoud.innerHTML = `
        <p class="muted" style="margin-top:0">${escapeHtml(vorig.naam)}: ${vorigeRijen.length} leerlingen met leergeld.</p>

        <h3 class="lg-kop">Ook dit jaar leergeld (${nogSteeds.length})</h3>
        ${tabel(nogSteeds, [
          { kop: 'Naam', waarde: (r) => r.naam },
          { kop: `Groep ${vorig.naam}`, waarde: (r) => r.vorigGroep },
          { kop: `Groep ${schooljaar.naam}`, waarde: (r) => r.nuGroep },
        ])}

        <h3 class="lg-kop">Vorig jaar wel, nu niet (${nietMeer.length})</h3>
        <p class="muted" style="margin:0 0 6px">${aanvragen} van hen zitten nog op school en kunnen het mogelijk nog aanvragen. Grijs: niet gevonden in ${escapeHtml(schooljaar.naam)} (waarschijnlijk van school af). ≈ = gekoppeld op een iets andere naam; houd de muis erop voor beide namen.</p>
        ${tabel(nietMeer, [
          { kop: 'Naam', waarde: (r) => r.naam },
          { kop: `Groep ${vorig.naam}`, waarde: (r) => r.vorigGroep },
          { kop: `Groep ${schooljaar.naam}`, waarde: (r) => (r.opSchool ? r.nuGroep : '—') },
        ])}`;
    } catch (err) {
      console.error(err);
      inhoud.innerHTML = '<p class="muted">Vergelijken is mislukt.</p>';
    }
  }

  // --- Leergeld: zoeken en koppelen --------------------------------------
  const zoek = root.querySelector('#leergeld-zoek');
  const resultaten = root.querySelector('#zoek-resultaten');

  zoek.addEventListener('input', () => {
    const q = zoek.value.trim().toLowerCase();
    if (!q) {
      resultaten.hidden = true;
      resultaten.innerHTML = '';
      return;
    }
    const treffers = alleLeerlingen
      .filter((l) => !l.leergeld)
      .filter((l) => `${l.voornaam} ${l.achternaam}`.toLowerCase().includes(q))
      .slice(0, 8);

    resultaten.innerHTML = treffers.length
      ? treffers
          .map(
            (l) => `<button class="zoek-item" data-koppel="${l.id}">
              <span>${escapeHtml(pseudoniem(l.voornaam, l.achternaam))}</span>
              <span class="muted">${escapeHtml(groepNaam.get(l.groep_id) || '')}</span>
            </button>`
          )
          .join('')
      : '<div class="zoek-leeg">Geen leerlingen gevonden.</div>';
    resultaten.hidden = false;
  });

  resultaten.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-koppel]');
    if (!btn) return;
    const l = alleLeerlingen.find((x) => x.id === btn.dataset.koppel);
    const startbedrag = l ? groepJaarTotaal(l.groep_id) : 0;
    await setLeergeld(btn.dataset.koppel, { leergeld: true, leergeld_bedrag: startbedrag, betaler: 'leergeld' });
    await renderOverzicht(root);
  });

  const leergeldBody = root.querySelector('#leergeld-body');

  // Sorteren op naam of groep; nogmaals klikken draait de volgorde om.
  const leergeldKoppen = root.querySelector('#leergeld-koppen');
  leergeldKoppen.addEventListener('click', (e) => {
    const knop = e.target.closest('[data-sorteer]');
    if (!knop) return;
    const kolom = knop.dataset.sorteer;
    if (leergeldSortering.kolom === kolom) {
      leergeldSortering.richting *= -1;
    } else {
      leergeldSortering.kolom = kolom;
      leergeldSortering.richting = 1;
    }
    bewaarLeergeldSortering(leergeldSortering);
    leergeldKoppen.innerHTML =
      leergeldKopHtml('naam', 'Naam', leergeldSortering) +
      leergeldKopHtml('groep', 'Groep', leergeldSortering) +
      '<th>Betaler</th><th>Bedrag</th><th></th>';
    leergeldBody.innerHTML = leergeldRijenHtml(
      alleLeerlingen,
      groepNaam,
      groepJaarTotaal,
      groepVolgorde,
      leergeldSortering
    );
  });

  leergeldBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ontkoppel]');
    if (!btn) return;
    await setLeergeld(btn.dataset.ontkoppel, { leergeld: false, betaler: 'leergeld' });
    await renderOverzicht(root);
  });

  // Betaler wijzigen (Leergeld of bewindvoerder).
  leergeldBody.addEventListener('change', async (e) => {
    const sel = e.target.closest('.betaler-select');
    if (!sel) return;
    try {
      await setLeergeld(sel.dataset.id, { betaler: sel.value });
      await renderOverzicht(root);
    } catch (err) {
      console.error(err);
    }
  });

  // Bedrag handmatig aanpassen (opslaan bij wijzigen/verlaten van het veld).
  leergeldBody.addEventListener('change', async (e) => {
    const input = e.target.closest('.leergeld-bedrag-input');
    if (!input) return;
    const bedrag = Math.max(0, Number(input.value) || 0);
    input.value = bedrag.toFixed(2);
    try {
      await setLeergeld(input.dataset.id, { leergeld_bedrag: bedrag });
    } catch (err) {
      console.error(err);
    }
  });

  // --- Overgemaakt: klik op een bedrag → uitklap-popup ------------------

  // Werkt één cel van de Overgemaakt-rij + het totaal bij na een wijziging.
  function ververOgCel(maand) {
    const cel = root.querySelector(`.overgemaakt-rij [data-col="${maand}"] .cel-inhoud`);
    if (cel) {
      const heeft = (overgemaaktPerMaand[maand] || []).length > 0;
      cel.innerHTML = heeft
        ? `<button type="button" class="og-bedrag" data-maand="${maand}">${euro.format(
            overgemaaktSom(maand)
          )}</button>`
        : '<span class="leeg">—</span>';
      const knop = cel.querySelector('.og-bedrag');
      if (knop) knop.addEventListener('click', () => openOgBreakdown(maand));
    }
    const totCel = root.querySelector('#overgemaakt-totaal');
    if (totCel) totCel.textContent = euro.format(overgemaaktTotaal());
  }

  function openOgBreakdown(maand) {
    const entries = overgemaaktPerMaand[maand] || [];
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-card">
        <div class="modal-kop">
          <h2>Overgemaakt · ${MAANDEN[maand - 1]}</h2>
          <button type="button" class="modal-x" aria-label="Sluiten">✕</button>
        </div>
        <p class="muted" style="margin-top:0">Losse betalingen van deze maand. Je kunt bedrag en opmerking aanpassen of een betaling verwijderen.</p>
        <div class="og-lijst" id="og-lijst">
          ${entries.map(ogRijHtml).join('') || '<p class="muted">Geen betalingen deze maand.</p>'}
        </div>
        <p class="og-modal-totaal">Totaal: <strong id="og-modal-som">${euro.format(overgemaaktSom(maand))}</strong></p>
      </div>`;
    document.body.appendChild(overlay);

    const sluit = () => overlay.remove();
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) sluit();
    });
    overlay.querySelector('.modal-x').addEventListener('click', sluit);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') sluit();
    });

    const lijst = overlay.querySelector('#og-lijst');
    const updateTotalen = () => {
      overlay.querySelector('#og-modal-som').textContent = euro.format(overgemaaktSom(maand));
      ververOgCel(maand);
    };

    // Bedrag / opmerking aanpassen
    lijst.addEventListener('change', async (e) => {
      const rij = e.target.closest('.og-rij');
      if (!rij) return;
      const id = rij.dataset.id;
      const entry = entries.find((x) => x.id === id);
      if (!entry) return;
      if (e.target.classList.contains('og-bedrag-input')) {
        const bedrag = parseBedrag(e.target.value);
        e.target.value = String(bedrag).replace('.', ',');
        entry.bedrag = bedrag;
        updateTotalen();
        try {
          await updateOvergemaakt(id, { bedrag });
        } catch (err) {
          console.error(err);
        }
      } else if (e.target.classList.contains('og-opm-input')) {
        const opmerking = e.target.value.trim() || null;
        entry.opmerking = opmerking;
        try {
          await updateOvergemaakt(id, { opmerking });
        } catch (err) {
          console.error(err);
        }
      }
    });

    // Verwijderen
    lijst.addEventListener('click', async (e) => {
      const del = e.target.closest('.og-del');
      if (!del) return;
      const rij = del.closest('.og-rij');
      const id = rij.dataset.id;
      const idx = entries.findIndex((x) => x.id === id);
      if (idx >= 0) entries.splice(idx, 1);
      rij.remove();
      if (!entries.length) lijst.innerHTML = '<p class="muted">Geen betalingen deze maand.</p>';
      updateTotalen();
      try {
        await deleteOvergemaakt(id);
      } catch (err) {
        console.error(err);
      }
    });

    lijst.querySelector('.og-bedrag-input')?.focus();
  }

  root.querySelectorAll('.og-bedrag').forEach((knop) => {
    knop.addEventListener('click', () => openOgBreakdown(Number(knop.dataset.maand)));
  });
}
