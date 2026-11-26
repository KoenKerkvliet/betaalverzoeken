// EDEX-import — VOLLEDIG in de browser.
//
// Privacy: het XML-bestand wordt hier lokaal ingelezen en geparsed. Alleen
// schooljaar, voornaam, achternaam, groep en instroomdatum worden eruit gehaald;
// van de instroomdatum wordt alleen een maandnummer (1-10) opgeslagen. Leerkrachten
// en alle overige velden worden genegeerd en verlaten de browser niet. Bij
// opslaan wordt de naam client-side versleuteld; Supabase ziet alleen ciphertext.

import {
  findOrCreateSchooljaar,
  findOrCreateGroep,
  getGroepen,
  getLeerlingen,
  insertLeerlingen,
  deleteLeerling,
  updateLeerling,
  getBetalingen,
  upsertBetalingen,
  getBetalingenVoorMaanden,
  getTsoDagen,
  getVrijeDagen,
} from './data.js';
import { encryptText, decryptText, isUnlocked } from './crypto.js';
import { getHuidigSchooljaar } from './state.js';
import { euro } from './supabaseClient.js';
import { MAANDEN } from './config.js';
import { huidigeSchoolMaand } from './util.js';

// Kalendermaand -> schoolmaand (1 = Aug/sept … 10 = Juni/juli).
const SCHOOLMAAND = { 8: 1, 9: 1, 10: 2, 11: 3, 12: 4, 1: 5, 2: 6, 3: 7, 4: 8, 5: 9, 6: 10, 7: 10 };

// Eerste en laatste kalenderdag van een schoolmaand (1 = Aug/sept … 10 = Juni/juli).
function schoolmaandPeriode(maand, start) {
  const pad = (n) => String(n).padStart(2, '0');
  const laatsteDag = (j, m) => new Date(Date.UTC(j, m, 0)).getUTCDate();
  if (maand === 1) return [`${start}-08-01`, `${start}-09-30`];
  if (maand === 10) return [`${start + 1}-06-01`, `${start + 1}-07-31`];
  const kal = maand <= 4 ? maand + 8 : maand - 4; // 2..4 = okt..dec, 5..9 = jan..mei
  const jaar = maand <= 4 ? start : start + 1;
  return [`${jaar}-${pad(kal)}-01`, `${jaar}-${pad(kal)}-${laatsteDag(jaar, kal)}`];
}

// Eerste dag met TSO in een schoolmaand: geen weekend, geen vrije dag uit het
// vakantierooster en voor groep 1 geen vrijdag. null als die er niet is.
export function eersteTsoDag(maand, start, groep1, vrijeDagen = []) {
  const [van, tot] = schoolmaandPeriode(maand, start);
  for (let t = Date.parse(`${van}T00:00:00Z`); ; t += 86400000) {
    const dag = new Date(t);
    const iso = dag.toISOString().slice(0, 10);
    if (iso > tot) return null;
    const wd = dag.getUTCDay(); // 0 = zondag … 6 = zaterdag
    if (wd === 0 || wd === 6 || (groep1 && wd === 5)) continue;
    if (vrijeDagen.some((v) => iso >= v.van && iso <= v.tot)) continue;
    return iso;
  }
}

// Schoolafspraak: wie in de loop van een maand instroomt, betaalt die maand
// niet. Wie op of vóór de eerste TSO-dag van de maand start (bijv. de eerste
// schooldag na een vakantie of na een weekend), doet de hele maand mee en
// betaalt wel. Geldt voor alle groepen, alleen als de instroomdatum in het
// schooljaar van het bestand valt (1 aug t/m 31 jul; het jaartal komt uit de
// naam, dus "2026-2027 test" telt als 2026-2027).
// Geeft { instroom_maand[, uitgesloten_maand] } terug, of {} als de regel niet
// geldt. Instroom halverwege juni/juli: dat schooljaar niets betalen.
export function instroomRegel(datum, schooljaar, jaargroep, vrijeDagen = []) {
  const d = String(datum || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const j = String(schooljaar || '').match(/(\d{4})/);
  if (!d || !j) return {};
  const start = Number(j[1]);
  const iso = d[0];
  if (iso < `${start}-08-01` || iso > `${start + 1}-07-31`) return {};
  const maand = SCHOOLMAAND[Number(d[2])];
  if (!maand) return {};
  const eerste = eersteTsoDag(maand, start, String(jaargroep).trim() === '1', vrijeDagen);
  if (!eerste || iso <= eerste) return { instroom_maand: maand };
  if (maand === 10) return { instroom_maand: 10, uitgesloten_maand: 10 };
  return { instroom_maand: maand + 1 };
}

// Leest en parset een EDEX-XML-string.
export function parseEdex(xmlTekst, vrijeDagen = []) {
  const doc = new DOMParser().parseFromString(xmlTekst, 'application/xml');

  if (doc.querySelector('parsererror')) {
    return { fout: 'Dit lijkt geen geldig XML-bestand te zijn.' };
  }
  if (doc.documentElement.nodeName !== 'EDEX') {
    return { fout: 'Dit is geen EDEX-bestand (verwacht een <EDEX>-element).' };
  }

  const schooljaar = doc.querySelector('EDEX > school > schooljaar')?.textContent?.trim() || '';

  // Groep-key -> naam. Scope naar EDEX > groepen, anders matcht ook het
  // <groepen>-blok binnen een leerkracht (die lege groep-refs bevat).
  const groepNaam = new Map();
  doc.querySelectorAll('EDEX > groepen > groep').forEach((g) => {
    const key = g.getAttribute('key');
    const naam = g.querySelector('naam')?.textContent?.trim() || '';
    if (key) groepNaam.set(key, naam);
  });

  // Leerlingen (leerkrachten expliciet overgeslagen)
  const leerlingen = [];
  doc.querySelectorAll('EDEX > leerlingen > leerling').forEach((l) => {
    const achternaamKern = l.querySelector('achternaam')?.textContent?.trim() || '';

    // Tussenvoegsel staat in EDEX vaak in een apart veld (bijv. <voorvoegsel>).
    // Pak elk kind-element met 'voorvoegsel' of 'tussenvoegsel' in de tagnaam.
    let tussenvoegsel = '';
    for (const kind of l.children) {
      const tag = kind.tagName.toLowerCase();
      if ((tag.includes('voorvoegsel') || tag.includes('tussenvoegsel')) && kind.textContent.trim()) {
        tussenvoegsel = kind.textContent.trim();
        break;
      }
    }
    const achternaam = tussenvoegsel ? `${tussenvoegsel} ${achternaamKern}` : achternaamKern;

    const roepnaam = l.querySelector('roepnaam')?.textContent?.trim() || '';
    const voornamen = l.querySelector('voornamen')?.textContent?.trim() || '';
    const voornaam = roepnaam || voornamen; // roepnaam heeft voorkeur
    const groepRef = l.querySelector('groep')?.getAttribute('key') || '';
    const groep = groepNaam.get(groepRef) || '(onbekende groep)';

    // De instroomdatum wordt alleen hier gelezen en omgezet naar een
    // maandnummer; de datum zelf verlaat de browser niet.
    const instroomdatum = l.querySelector(':scope > instroomdatum')?.textContent?.trim() || '';
    const jaargroep = l.querySelector(':scope > jaargroep')?.textContent?.trim() || '';
    const instroom = instroomRegel(instroomdatum, schooljaar, jaargroep, vrijeDagen);

    if (voornaam || achternaam) {
      leerlingen.push({ voornaam, achternaam, groep, ...instroom });
    }
  });

  const startJaar = Number(schooljaar.match(/(\d{4})/)?.[1]);
  const roosterOntbreekt =
    !!startJaar &&
    !vrijeDagen.some((v) => v.tot >= `${startJaar}-08-01` && v.van <= `${startJaar + 1}-07-31`);

  return {
    schooljaar,
    roosterOntbreekt,
    groepen: [...groepNaam.values()], // in bestandsvolgorde
    leerlingen,
  };
}

export async function renderImport(root, onKlaar) {
  root.innerHTML = `
    <header class="page-head">
      <h1>Importeren</h1>
      <p class="muted">Kies een bestand — de app herkent zelf of het een EDEX-bestand (.xml) of een betaal-export (.xlsx) is.</p>
    </header>

    <section class="kaart">
      <div class="privacy-note">
        🔒 Het bestand wordt <strong>volledig in je browser</strong> verwerkt.
        Bij EDEX worden alleen schooljaar, voornaam, achternaam, groep en instroomdatum gelezen.
        Van de instroomdatum wordt alleen de maand bewaard waarin het kind gaat betalen;
        de datum zelf verlaat je browser niet. Bij een
        betaal-export worden namen alleen lokaal gematcht en verlaat er geen naam je computer —
        er worden enkel bedragen per leerling opgeslagen.
      </div>

      <div class="inline-form">
        <label>
          Bestand (EDEX .xml of export .xlsx)
          <input type="file" id="edex-file" />
        </label>
      </div>

      <p id="import-status" class="msg"></p>
    </section>

    <section id="import-resultaat"></section>
  `;

  const fileInput = root.querySelector('#edex-file');
  const status = root.querySelector('#import-status');
  const resultaat = root.querySelector('#import-resultaat');

  fileInput.addEventListener('change', async () => {
    resultaat.innerHTML = '';
    status.className = 'msg';
    status.textContent = '';

    const file = fileInput.files?.[0];
    if (!file) return;

    // Automatische herkenning: .xlsx/.xls = betaal-export, anders EDEX (.xml)
    const naam = file.name.toLowerCase();
    if (naam.endsWith('.xlsx') || naam.endsWith('.xls')) {
      await verwerkExport(file, resultaat, status);
      fileInput.value = '';
      return;
    }

    let tekst;
    try {
      tekst = await file.text();
    } catch {
      status.className = 'msg error';
      status.textContent = 'Kon het bestand niet lezen.';
      return;
    }

    let vrijeDagen = [];
    try {
      vrijeDagen = await getVrijeDagen();
    } catch (e) {
      console.error(e);
    }
    const parse = parseEdex(tekst, vrijeDagen);
    if (parse.fout) {
      status.className = 'msg error';
      status.textContent = parse.fout;
      return;
    }
    if (!parse.schooljaar) {
      status.className = 'msg error';
      status.textContent = 'Geen schooljaar gevonden in dit bestand.';
      return;
    }
    if (!parse.groepen.length && !parse.leerlingen.length) {
      status.className = 'msg info';
      status.textContent = 'Geen groepen of leerlingen gevonden in dit bestand.';
      return;
    }

    toonResultaat(resultaat, parse, onKlaar);
    status.className = 'msg success';
    status.textContent = `Schooljaar ${parse.schooljaar} · ${parse.leerlingen.length} leerling(en) in ${parse.groepen.length} groep(en).`;
  });
}

function toonResultaat(root, parse, onKlaar) {
  const { leerlingen } = parse;

  const perGroep = new Map();
  for (const l of leerlingen) {
    if (!perGroep.has(l.groep)) perGroep.set(l.groep, []);
    perGroep.get(l.groep).push(l);
  }
  const sorteerGroepen = [...perGroep.keys()].sort((a, b) =>
    a.localeCompare(b, 'nl', { numeric: true })
  );

  const blokken = sorteerGroepen
    .map((groep) => {
      const rijen = perGroep
        .get(groep)
        .sort((a, b) => a.voornaam.localeCompare(b.voornaam, 'nl'))
        .map(
          (l) => `
          <tr><td>${escapeHtml(l.voornaam)}</td><td>${escapeHtml(l.achternaam)}</td><td>${betaaltVanaf(l)}</td></tr>`
        )
        .join('');
      return `
        <div class="kaart">
          <h2>${escapeHtml(groep)} <span class="muted">· ${perGroep.get(groep).length}</span></h2>
          <table class="import-tabel">
            <thead><tr><th>Voornaam</th><th>Achternaam</th><th>Betaalt vanaf</th></tr></thead>
            <tbody>${rijen}</tbody>
          </table>
        </div>`;
    })
    .join('');

  root.innerHTML = `
    <div class="kaart">
      <p class="muted" style="margin-top:0">Controleer de gegevens en sla ze daarna versleuteld op onder schooljaar <strong>${escapeHtml(
        parse.schooljaar
      )}</strong>. Bestaande groepen/leerlingen worden niet dubbel toegevoegd.</p>
      ${
        parse.roosterOntbreekt
          ? `<p class="msg error">Er staan nog geen vrije dagen voor dit schooljaar in <a href="#/instellingen">Instellingen</a>. De instroommaand wordt nu alleen op weekenden berekend; vul eerst het vakantierooster in voor een juiste "Betaalt vanaf".</p>`
          : ''
      }
      <button class="btn btn-primary" id="opslaan-btn">Versleuteld opslaan in portaal</button>
      <p id="opslaan-status" class="msg"></p>
    </div>
    ${blokken}
  `;

  const btn = root.querySelector('#opslaan-btn');
  const status = root.querySelector('#opslaan-status');
  btn.addEventListener('click', () => slaImportOp(parse, btn, status, onKlaar));
}

async function slaImportOp(parse, btn, status, onKlaar) {
  if (!isUnlocked()) {
    status.className = 'msg error';
    status.textContent = 'De encryptie is niet ontgrendeld. Herlaad de pagina en voer je passphrase in.';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Bezig met opslaan…';
  status.className = 'msg';
  status.textContent = '';

  try {
    // 1. Schooljaar vinden of aanmaken
    const schooljaar = await findOrCreateSchooljaar(parse.schooljaar);

    // 2. Groepen vinden of aanmaken (in bestandsvolgorde) binnen dit schooljaar
    const naamNaarId = new Map();
    for (let i = 0; i < parse.groepen.length; i++) {
      const g = await findOrCreateGroep(parse.groepen[i], i, schooljaar.id);
      naamNaarId.set(g.naam.toLowerCase(), g.id);
    }

    // 3. Bestaande leerlingen ontsleutelen voor ontdubbeling
    const bestaand = await getLeerlingen();
    const bestaandSet = new Set();
    const bestaandOpSleutel = new Map();
    for (const b of bestaand) {
      try {
        const { v, a } = JSON.parse(await decryptText(b.enc_naam, b.iv));
        bestaandSet.add(sleutel(b.groep_id, v, a));
        bestaandOpSleutel.set(sleutel(b.groep_id, v, a), b);
        b.naam = { v, a };
      } catch {
        /* onleesbaar record — overslaan */
      }
    }

    // 4. Nieuwe leerlingen versleuteld opslaan
    const toevoegen = [];
    const instroomBijwerken = []; // bestaande leerlingen zonder instroommaand
    let geenGroep = 0;
    let dubbel = 0;
    let metInstroom = 0;
    for (const l of parse.leerlingen) {
      const gid = naamNaarId.get(l.groep.toLowerCase());
      if (!gid) {
        geenGroep++;
        continue;
      }
      const k = sleutel(gid, l.voornaam, l.achternaam);
      if (bestaandSet.has(k)) {
        dubbel++;
        // Instroommaand alleen aanvullen als die nog leeg is: een eigen keuze
        // op het groepsscherm wordt nooit overschreven.
        const b = bestaandOpSleutel.get(k);
        if (b && l.instroom_maand && !b.instroom_maand) {
          const velden = { instroom_maand: l.instroom_maand };
          const uit = b.uitgesloten_maanden || [];
          if (l.uitgesloten_maand && !uit.includes(l.uitgesloten_maand)) {
            velden.uitgesloten_maanden = [...uit, l.uitgesloten_maand].sort((x, y) => x - y);
          }
          instroomBijwerken.push({ id: b.id, velden });
          b.instroom_maand = l.instroom_maand;
        }
        continue;
      }
      bestaandSet.add(k);
      const enc = await encryptText(JSON.stringify({ v: l.voornaam, a: l.achternaam }));
      // Elke rij krijgt dezelfde velden: bij een bulk-insert vult supabase-js
      // ontbrekende velden met null, en uitgesloten_maanden mag niet null zijn.
      if (l.instroom_maand) metInstroom++;
      toevoegen.push({
        groep_id: gid,
        enc_naam: enc.ct,
        iv: enc.iv,
        instroom_maand: l.instroom_maand || null,
        uitgesloten_maanden: l.uitgesloten_maand ? [l.uitgesloten_maand] : [],
      });
    }

    await insertLeerlingen(toevoegen);
    for (const { id, velden } of instroomBijwerken) {
      await updateLeerling(id, velden);
    }
    metInstroom += instroomBijwerken.length;

    const delen = [`Schooljaar ${schooljaar.naam}`, `${toevoegen.length} leerling(en) toegevoegd`];
    if (dubbel) delen.push(`${dubbel} al aanwezig`);
    if (metInstroom) delen.push(`${metInstroom} met instroommaand`);
    if (geenGroep) delen.push(`${geenGroep} zonder groep overgeslagen`);
    status.className = 'msg success';
    status.textContent = delen.join(' · ');
    btn.textContent = 'Klaar';

    // 5. Leerlingen die in de app staan maar niet (meer) in dit EDEX-bestand:
    //    vertrokken of van groep gewisseld. De import haalt zelf nooit iets weg,
    //    dus de gebruiker kiest per leerling wat er moet gebeuren.
    const ontbrekend = await zoekOntbrekend(parse, schooljaar, naamNaarId, bestaand);
    if (ontbrekend.length) {
      toonOntbrekend(status, ontbrekend, () => onKlaar?.(schooljaar.id));
      return;
    }

    if (typeof onKlaar === 'function') await onKlaar(schooljaar.id);
  } catch (err) {
    console.error(err);
    status.className = 'msg error';
    status.textContent = 'Opslaan mislukt. Probeer het opnieuw.';
    btn.textContent = 'Versleuteld opslaan in portaal';
    btn.disabled = false;
  }
}

// Leerlingen van dit schooljaar die niet in het EDEX-bestand voorkomen. Match op
// groep + volledige naam, of losser op groep + voornaam + achternaam-kern (zoals
// bij de betaal-import), zodat tussenvoegsels en accenten geen valse meldingen
// geven. Leerlingen die al als uitgestroomd gemarkeerd zijn, tellen niet mee.
async function zoekOntbrekend(parse, schooljaar, naamNaarId, bestaand) {
  const groepen = await getGroepen(schooljaar.id);
  const groepNaam = new Map(groepen.map((g) => [g.id, g.naam]));
  const groepVolgorde = new Map(groepen.map((g) => [g.id, g.volgorde]));

  const inEdex = new Set();
  const edexGroepVanNaam = new Map(); // genormaliseerde naam -> groep in EDEX
  for (const l of parse.leerlingen) {
    const naam = `${l.voornaam} ${l.achternaam}`;
    edexGroepVanNaam.set(normaliseer(naam), l.groep);
    const gid = naamNaarId.get(l.groep.toLowerCase());
    if (!gid) continue;
    inEdex.add(`${gid}|${normaliseer(naam)}`);
    inEdex.add(losseSleutel(gid, naam));
  }

  const ontbrekend = bestaand.filter((b) => {
    if (!groepNaam.has(b.groep_id) || !b.naam || b.uitstroom_maand) return false;
    const naam = `${b.naam.v} ${b.naam.a}`;
    return (
      !inEdex.has(`${b.groep_id}|${normaliseer(naam)}`) &&
      !inEdex.has(losseSleutel(b.groep_id, naam))
    );
  });
  if (!ontbrekend.length) return [];

  const aantalBetalingen = new Map();
  for (const bet of await getBetalingen(ontbrekend.map((b) => b.id))) {
    aantalBetalingen.set(bet.leerling_id, (aantalBetalingen.get(bet.leerling_id) || 0) + 1);
  }

  return ontbrekend
    .map((b) => {
      const naam = `${b.naam.v}${b.naam.a ? ' ' + b.naam.a : ''}`;
      const groep = groepNaam.get(b.groep_id);
      const nuIn = edexGroepVanNaam.get(normaliseer(naam));
      return {
        id: b.id,
        naam,
        groep,
        volgorde: groepVolgorde.get(b.groep_id) ?? 99,
        betalingen: aantalBetalingen.get(b.id) || 0,
        hint: nuIn && nuIn.toLowerCase() !== groep.toLowerCase() ? nuIn : null,
      };
    })
    .sort((x, y) => x.volgorde - y.volgorde || x.naam.localeCompare(y.naam, 'nl'));
}

function toonOntbrekend(status, lijst, naarOverzicht) {
  const standaardMaand = huidigeSchoolMaand();
  const maandOpties = MAANDEN.map(
    (m, i) => `<option value="${i + 1}"${i + 1 === standaardMaand ? ' selected' : ''}>${m}</option>`
  ).join('');

  const rijen = lijst
    .map(
      (l) => `
      <tr data-id="${l.id}">
        <td>${escapeHtml(l.naam)}${
          l.hint
            ? `<div class="ontbrekend-hint">Staat in EDEX nu in groep ${escapeHtml(l.hint)}</div>`
            : ''
        }</td>
        <td>${escapeHtml(l.groep)}</td>
        <td>${l.betalingen}</td>
        <td><select class="ontbrekend-maand">${maandOpties}</select></td>
        <td class="ontbrekend-acties">
          <button type="button" class="btn btn-primary" data-actie="uitstroom">Uitgestroomd</button>
          <button type="button" class="btn btn-ghost btn-danger" data-actie="verwijder">Verwijderen</button>
        </td>
      </tr>`
    )
    .join('');

  const blok = document.createElement('div');
  blok.className = 'ontbrekend-blok';
  blok.innerHTML = `
    <h3>Niet meer in EDEX · ${lijst.length}</h3>
    <p class="muted">Deze leerlingen staan in de app, maar niet in dit EDEX-bestand. Waarschijnlijk zijn ze vertrokken of van groep gewisseld. Zolang je niets kiest, tellen ze gewoon mee in de aantallen en rapporten.</p>
    <p class="muted"><strong>Uitgestroomd</strong> bewaart de leerling en de betalingen; vanaf de gekozen maand telt hij nergens meer mee. <strong>Verwijderen</strong> is voor een dubbele of foutieve leerling; betalingen en notities verdwijnen dan ook.</p>
    <table class="import-tabel ontbrekend-tabel">
      <thead><tr><th>Naam</th><th>Groep</th><th>Betalingen</th><th>Uitgestroomd vanaf</th><th></th></tr></thead>
      <tbody>${rijen}</tbody>
    </table>
    <button type="button" class="btn btn-primary" id="ontbrekend-klaar">Klaar, naar overzicht</button>`;
  status.insertAdjacentElement('afterend', blok);

  blok.querySelector('#ontbrekend-klaar').addEventListener('click', naarOverzicht);

  blok.querySelector('tbody').addEventListener('click', async (e) => {
    const knop = e.target.closest('[data-actie]');
    if (!knop) return;
    const rij = knop.closest('tr');
    const l = lijst.find((x) => x.id === rij.dataset.id);
    const acties = rij.querySelector('.ontbrekend-acties');
    const select = rij.querySelector('.ontbrekend-maand');

    try {
      if (knop.dataset.actie === 'uitstroom') {
        const maand = Number(select.value);
        await updateLeerling(l.id, { uitstroom_maand: maand });
        acties.innerHTML = `<span class="ontbrekend-klaar">✓ Uitgestroomd vanaf ${MAANDEN[maand - 1]}</span>`;
      } else {
        const waarschuwing = l.betalingen
          ? `\n\nLet op: ${l.betalingen} betaling(en) van deze leerling worden ook verwijderd.`
          : '';
        if (!window.confirm(`${l.naam} (${l.groep}) verwijderen?${waarschuwing}`)) return;
        await deleteLeerling(l.id);
        acties.innerHTML = '<span class="ontbrekend-klaar">✓ Verwijderd</span>';
      }
      select.disabled = true;
    } catch (err) {
      console.error(err);
      acties.insertAdjacentHTML(
        'beforeend',
        '<div class="ontbrekend-hint">Opslaan mislukt, probeer het opnieuw.</div>'
      );
    }
  });
}

// Tekst voor de importpreview: vanaf welke maand de leerling betaalt.
function betaaltVanaf(l) {
  if (!l.instroom_maand || l.instroom_maand === 1) return '<span class="muted">begin schooljaar</span>';
  if (l.uitgesloten_maand) return 'dit schooljaar niet (instroom juni/juli)';
  return escapeHtml(MAANDEN[l.instroom_maand - 1]);
}

function sleutel(groepId, voornaam, achternaam) {
  return `${groepId}|${(voornaam || '').toLowerCase()}|${(achternaam || '').toLowerCase()}`;
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// ===========================================================================
// Betaal-export (.xlsx) — kolommen: Groep · Leerling · Betaling
// ===========================================================================

// Normaliseert een naam voor matching: accenten weg, kleine letters,
// dubbele spaties samengevoegd. Zo matchen "Romée" en "Romee",
// "van  der Wal" en "van der Wal", enz.
function normaliseer(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function naamSleutel(groep, naam) {
  return `${normaliseer(groep)}|${normaliseer(naam)}`;
}

// Losse sleutel: groep + eerste woord (voornaam) + laatste woord (achternaam-kern).
// Negeert tussenvoegsels aan beide kanten.
function losseSleutel(groep, naam) {
  const woorden = normaliseer(naam).split(' ').filter(Boolean);
  const eerste = woorden[0] || '';
  const laatste = woorden[woorden.length - 1] || '';
  return `${normaliseer(groep)}|${eerste}|${laatste}`;
}

// Parset een .xlsx client-side met SheetJS (lazy geladen van de CDN).
async function parseExport(file) {
  const XLSX = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs');
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const json = XLSX.utils.sheet_to_json(ws, { defval: '' });
  return json
    .map((r) => ({
      groep: String(r.Groep ?? r.groep ?? '').trim(),
      leerling: String(r.Leerling ?? r.leerling ?? '').trim(),
      bedrag: Number(r.Betaling ?? r.betaling ?? 0) || 0,
    }))
    .filter((r) => r.leerling);
}

// Popup om één of meerdere maanden te kiezen. Resolvt met een gesorteerde
// array van maandnummers, of null bij annuleren.
function kiesMaanden() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'gate-overlay';
    overlay.innerHTML = `
      <div class="auth-card">
        <div class="auth-brand">
          <div class="auth-logo">📅</div>
          <h1>Voor welke maand(en)?</h1>
          <p class="muted">Kies één maand, of meerdere om een gecombineerde betaling automatisch over die maanden te splitsen (op basis van het verschuldigde bedrag per maand).</p>
        </div>
        <form id="maand-form" class="auth-form">
          <div class="maand-keuze">
            ${MAANDEN.map(
              (m, i) =>
                `<label class="maand-optie"><input type="checkbox" value="${i + 1}" /> ${m}</label>`
            ).join('')}
          </div>
          <p id="maand-msg" class="msg"></p>
          <div style="display:flex;gap:8px">
            <button type="submit" class="btn btn-primary">Verwerken</button>
            <button type="button" class="btn btn-ghost" id="maand-annuleer">Annuleren</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#maand-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const gekozen = [...overlay.querySelectorAll('.maand-keuze input:checked')]
        .map((c) => Number(c.value))
        .sort((a, b) => a - b);
      if (!gekozen.length) {
        const msg = overlay.querySelector('#maand-msg');
        msg.textContent = 'Kies minstens één maand.';
        msg.className = 'msg error';
        return;
      }
      overlay.remove();
      resolve(gekozen);
    });
    overlay.querySelector('#maand-annuleer').addEventListener('click', () => {
      overlay.remove();
      resolve(null);
    });
  });
}

async function verwerkExport(file, root, status) {
  if (!isUnlocked()) {
    status.className = 'msg error';
    status.textContent = 'De encryptie is niet ontgrendeld. Herlaad de pagina en voer je passphrase in.';
    return;
  }

  status.className = 'msg';
  status.textContent = 'Bestand lezen…';

  let rows;
  try {
    rows = await parseExport(file);
  } catch (err) {
    console.error(err);
    status.className = 'msg error';
    status.textContent = 'Kon het Excel-bestand niet lezen.';
    return;
  }
  if (!rows.length) {
    status.className = 'msg info';
    status.textContent = 'Geen betalingen gevonden in dit bestand (verwacht kolommen Groep, Leerling, Betaling).';
    return;
  }

  const maanden = await kiesMaanden();
  if (maanden == null) {
    status.className = 'msg info';
    status.textContent = 'Import geannuleerd.';
    return;
  }

  status.textContent = 'Verwerken…';

  const schooljaar = getHuidigSchooljaar();
  const dagprijs = Number(schooljaar.tso_dagprijs) || 0;
  const groepen = await getGroepen(schooljaar.id);
  const groepNaam = new Map(groepen.map((g) => [g.id, g.naam]));

  // Verschuldigd bedrag per groep/maand (voor het splitsen over maanden).
  const dagenMap = new Map();
  for (const d of await getTsoDagen(groepen.map((g) => g.id))) {
    dagenMap.set(`${d.groep_id}:${d.maand}`, d.dagen);
  }

  // Onze (versleutelde) leerlingen ontsleutelen om op naam+groep te matchen.
  // Twee sleutels: exact (volledige naam) en los (voornaam + achternaam-kern),
  // zodat tussenvoegsels aan beide kanten niet uitmaken.
  const leerlingRows = await getLeerlingen(groepen.map((g) => g.id));
  const leerlingGroep = new Map(leerlingRows.map((r) => [r.id, r.groep_id]));
  const exactMap = new Map();
  const losMap = new Map();
  const losDubbel = new Set();
  for (const r of leerlingRows) {
    try {
      const { v, a } = JSON.parse(await decryptText(r.enc_naam, r.iv));
      const groep = groepNaam.get(r.groep_id);
      exactMap.set(naamSleutel(groep, `${v} ${a}`), r.id);
      const ls = losseSleutel(groep, `${v} ${a}`);
      if (losMap.has(ls)) losDubbel.add(ls);
      else losMap.set(ls, r.id);
    } catch {
      /* onleesbaar — overslaan */
    }
  }

  // Meerdere regels voor dezelfde leerling+maand worden opgeteld (bijv.
  // betaling in termijnen). Anders weigert de database de upsert.
  const perLeerling = new Map(); // leerling_id -> opgeteld bedrag
  const nietGevonden = [];
  for (const row of rows) {
    let id = exactMap.get(naamSleutel(row.groep, row.leerling));
    if (!id) {
      const ls = losseSleutel(row.groep, row.leerling);
      if (losMap.has(ls) && !losDubbel.has(ls)) id = losMap.get(ls);
    }
    if (!id) {
      nietGevonden.push(row);
      continue;
    }
    perLeerling.set(id, (perLeerling.get(id) || 0) + row.bedrag);
  }

  // Verdeel elke betaling over de gekozen maanden. Eerdere maanden worden tot
  // hun verschuldigde bedrag gevuld; de laatste maand krijgt de rest.
  const betalingen = [];
  for (const [leerling_id, som] of perLeerling) {
    const groepId = leerlingGroep.get(leerling_id);
    let rest = Math.round(som * 100) / 100;
    maanden.forEach((m, i) => {
      let bedrag;
      if (i === maanden.length - 1) {
        bedrag = rest;
      } else {
        const verschuldigd = (dagenMap.get(`${groepId}:${m}`) || 0) * dagprijs;
        bedrag = Math.min(rest, verschuldigd);
      }
      bedrag = Math.round(bedrag * 100) / 100;
      rest = Math.round((rest - bedrag) * 100) / 100;
      betalingen.push({ leerling_id, maand: m, bedrag });
    });
  }

  // Beveiliging tegen een oud exportbestand: een cel waar al een bedrag staat
  // wordt nooit teruggezet naar €0,00. Zonder dit zou een her-import van een
  // eerdere maand handmatig afgevinkte betalingen wissen.
  const bestaand = new Map();
  for (const b of await getBetalingenVoorMaanden([...perLeerling.keys()], maanden)) {
    bestaand.set(`${b.leerling_id}:${b.maand}`, Number(b.bedrag));
  }
  const teSchrijven = [];
  let beschermd = 0;
  for (const b of betalingen) {
    if (b.bedrag === 0 && (bestaand.get(`${b.leerling_id}:${b.maand}`) || 0) > 0) {
      beschermd++;
      continue;
    }
    teSchrijven.push(b);
  }

  try {
    await upsertBetalingen(teSchrijven);
  } catch (err) {
    console.error(err);
    status.className = 'msg error';
    status.textContent = 'Opslaan van betalingen mislukt.';
    return;
  }

  const maandNamen = maanden.map((m) => MAANDEN[m - 1]).join(', ');
  status.className = 'msg success';
  status.textContent = `${maandNamen}: ${perLeerling.size} leerling(en) verwerkt${
    nietGevonden.length ? `, ${nietGevonden.length} niet gekoppeld` : ''
  }${beschermd ? `, ${beschermd} bestaande betaling(en) behouden` : ''}.`;

  root.innerHTML = `
    <div class="kaart">
      <h2>Betalingen · ${escapeHtml(maandNamen)}</h2>
      <p class="muted">${
        maanden.length > 1
          ? 'De betalingen zijn over de gekozen maanden verdeeld en staan bij de juiste leerlingen op de groepspagina\'s.'
          : 'De bedragen staan nu bij de juiste leerlingen op de groepspagina\'s.'
      }</p>
      ${
        beschermd
          ? `<p class="msg info">${beschermd} cel(len) stonden al op een bedrag en zijn niet teruggezet naar €0,00. Klopt dat niet, pas ze dan handmatig aan op de groepspagina.</p>`
          : ''
      }
      ${
        nietGevonden.length
          ? `<details style="margin-top:8px">
              <summary>${nietGevonden.length} regel(s) niet gekoppeld</summary>
              <p class="muted" style="font-size:12px">Deze namen/groepen kwamen niet overeen met een leerling in schooljaar ${escapeHtml(
                schooljaar.naam
              )}. Controleer de naam of importeer eerst de EDEX.</p>
              <table class="import-tabel">
                <thead><tr><th>Groep</th><th>Leerling</th><th>Bedrag</th></tr></thead>
                <tbody>${nietGevonden
                  .map(
                    (r) =>
                      `<tr><td>${escapeHtml(r.groep)}</td><td>${escapeHtml(
                        r.leerling
                      )}</td><td>${euro.format(r.bedrag)}</td></tr>`
                  )
                  .join('')}</tbody>
              </table>
            </details>`
          : ''
      }
    </div>`;
}
