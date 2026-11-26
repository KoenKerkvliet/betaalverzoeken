import { euro } from './supabaseClient.js';
import { MAANDEN } from './config.js';
import {
  getGroepen,
  getLeerlingen,
  insertLeerlingen,
  deleteLeerling,
  getBetalingen,
  updateBetaling,
  upsertBetaling,
  upsertBetalingen,
  deleteBetaling,
  deleteBetalingen,
  getTsoDagen,
  updateLeerling,
  getNotities,
  addNotitie,
  deleteNotitie,
} from './data.js';
import { encryptText, decryptText, isUnlocked } from './crypto.js';
import { getHuidigSchooljaar } from './state.js';
import {
  parseBedrag,
  huidigeSchoolMaand,
  decryptRegelingen,
  encryptRegelingen,
  betalerLabel,
} from './util.js';

// Staat de bulk-selectiemodus aan? Module-scope zodat hij een her-render van
// de groepspagina (na een bulk-actie) overleeft.
let bulkActief = false;

// Maakt van {voornaam, achternaam} het pseudoniem "Voornaam A." — de initiaal
// is die van de achternaam-kern (laatste woord), dus tussenvoegsels tellen niet.
function pseudoniem(v, a) {
  const kern = (a || '').trim().split(/\s+/).pop();
  return kern ? `${v} ${kern[0].toUpperCase()}.` : v;
}

function escapeAttr(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Status van een cel voor een leerling/maand: arceerklasse + tooltip.
// Volgorde: vóór instroom / na uitstroom (grijs) > regeling (rood) > uitgesloten (blauw).
// Gebruikt regelingenPlain (client-side ontsleutelde opmerkingen).
function celStatus(l, maand) {
  if (l.instroom_maand && maand < l.instroom_maand) return { klasse: 'voor-instroom', title: '' };
  if (l.uitstroom_maand && maand >= l.uitstroom_maand) {
    return { klasse: 'na-uitstroom', title: 'Uitgestroomd' };
  }
  const reg = l.regelingenPlain || {};
  if (Object.prototype.hasOwnProperty.call(reg, String(maand))) {
    return { klasse: 'regeling', title: reg[String(maand)] || '' };
  }
  if ((l.uitgesloten_maanden || []).includes(maand)) return { klasse: 'uitgesloten', title: '' };
  return { klasse: '', title: '' };
}

function uitstroomBadge(l) {
  return l.uitstroom_maand
    ? ` <span class="uitstroom-badge" title="Uitgestroomd vanaf ${MAANDEN[l.uitstroom_maand - 1]}">Uitgestroomd</span>`
    : '';
}

export async function renderGroep(root, id) {
  const schooljaar = getHuidigSchooljaar();
  const huidigMaand = huidigeSchoolMaand();

  const groepen = schooljaar ? await getGroepen(schooljaar.id) : [];
  const groep = groepen.find((g) => g.id === id);

  if (!groep) {
    root.innerHTML =
      '<div class="empty-state">Deze groep bestaat niet in dit schooljaar. Kies een groep in de zijbalk.</div>';
    return;
  }

  if (!isUnlocked()) {
    root.innerHTML = `
      <header class="page-head"><h1>Groep ${groep.naam}</h1></header>
      <div class="empty-state">De encryptie is niet ontgrendeld. Herlaad de pagina en voer je passphrase in.</div>`;
    return;
  }

  // Leerlingen ophalen en ontsleutelen
  const rijenData = await getLeerlingen(id);
  const leerlingen = [];
  for (const r of rijenData) {
    const extra = {
      leergeld: r.leergeld,
      betaler: r.betaler,
      instroom_maand: r.instroom_maand,
      uitstroom_maand: r.uitstroom_maand,
      uitgesloten_maanden: r.uitgesloten_maanden || [],
      regelingen: r.regelingen || {},
    };
    try {
      const { v, a } = JSON.parse(await decryptText(r.enc_naam, r.iv));
      leerlingen.push({ id: r.id, voornaam: v, achternaam: a, ...extra });
    } catch {
      leerlingen.push({ id: r.id, voornaam: '⚠︎ onleesbaar', achternaam: '', ...extra });
    }
  }
  // Regeling-opmerkingen ontsleutelen voor weergave (tooltip + menu).
  for (const l of leerlingen) l.regelingenPlain = await decryptRegelingen(l.regelingen);
  leerlingen.sort((x, y) => x.voornaam.localeCompare(y.voornaam, 'nl'));

  // Notities (logboek) per leerling — alleen rijen ophalen; tekst pas ontsleutelen
  // in het popup. Count bepaalt het icoon (notitie of +).
  const notitiesPerLeerling = new Map();
  for (const n of await getNotities(leerlingen.map((l) => l.id))) {
    if (!notitiesPerLeerling.has(n.leerling_id)) notitiesPerLeerling.set(n.leerling_id, []);
    notitiesPerLeerling.get(n.leerling_id).push(n);
  }

  // Betaalde bedragen per leerling per maand (record incl. id) + totaal per maand
  const betalingen = await getBetalingen(leerlingen.map((l) => l.id));
  const betaalRecord = new Map(); // "leerlingId:maand" -> betaling-record
  const maandTotaal = {};
  for (const b of betalingen) {
    betaalRecord.set(`${b.leerling_id}:${b.maand}`, b);
    maandTotaal[b.maand] = (maandTotaal[b.maand] || 0) + Number(b.bedrag);
  }

  // Verschuldigd bedrag per maand voor deze groep = TSO-dagen × dagprijs
  // (dezelfde bron als het Overzicht). Basis voor "markeer als betaald".
  const dagprijs = Number(schooljaar?.tso_dagprijs) || 0;
  const dagenPerMaand = {};
  for (const t of await getTsoDagen([id])) dagenPerMaand[t.maand] = Number(t.dagen) || 0;
  const verschuldigd = (maand) =>
    Math.round((dagenPerMaand[maand] || 0) * dagprijs * 100) / 100;

  const maandKoppen = MAANDEN.map(
    (m, i) =>
      `<th class="maand" data-maand="${i + 1}" title="Verschuldigd: ${euro.format(
        verschuldigd(i + 1)
      )}">${m}</th>`
  ).join('');

  // Totaalrij: hoeveel geld is die maand binnengekomen (som van betalingen)
  const totaalCellen = MAANDEN.map((_, i) => {
    const t = maandTotaal[i + 1];
    return `<td class="cel bedrag-cel maand-totaal">${t ? euro.format(t) : '<span class="leeg">—</span>'}</td>`;
  }).join('');

  // Cel per leerling per maand: alleen betaalde (geïmporteerde) bedragen tonen,
  // met arcering (instroom/regeling/uitgesloten) en tooltip bij een regeling.
  const cellenVoor = (l) =>
    MAANDEN.map((_, i) => {
      const maand = i + 1;
      const rec = betaalRecord.get(`${l.id}:${maand}`);
      const betaald = rec ? Number(rec.bedrag) : null;
      // €0,00 = wél een betaalregel maar niet betaald → rood signaal.
      const betaaldCls = betaald == null ? '' : betaald === 0 ? ' niet-betaald' : ' betaald';
      const inhoud = betaald != null ? euro.format(betaald) : '<span class="leeg">—</span>';
      const st = celStatus(l, maand);
      const cls = st.klasse ? ' ' + st.klasse : '';
      const titel = st.title ? ` title="${escapeAttr(st.title)}"` : '';
      return `<td class="cel bedrag-cel${betaaldCls}${cls} klikbaar" data-leerling="${l.id}" data-maand="${maand}"${titel}>${inhoud}</td>`;
    }).join('');

  // Notitie-cel: icoon + aantal als er notities zijn, anders een +.
  const notitieCelInhoud = (id) => {
    const n = (notitiesPerLeerling.get(id) || []).length;
    return n > 0
      ? `<button type="button" class="notitie-knop heeft" data-leerling="${id}" title="${n} notitie(s)">
           <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
             <path d="M4 4v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6H6a2 2 0 0 0-2 2z" />
             <path d="M14 2v6h6" /><line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="13" y2="17" />
           </svg><span class="notitie-count">${n}</span>
         </button>`
      : `<button type="button" class="notitie-knop leeg" data-leerling="${id}" title="Notitie toevoegen">+</button>`;
  };

  const leerlingRijen = leerlingen
    .map(
      (l) => `
      <tr class="${l.leergeld ? 'leergeld-rij' : ''}" data-rij="${l.id}">
        <th class="groep-cel" scope="row">
          <div class="leerling-cel">
            <button type="button" class="leerling-knop" data-leerling="${l.id}">
              <span class="ll-naam">${pseudoniem(l.voornaam, l.achternaam)}</span>${
        l.leergeld ? ` <span class="leergeld-badge">${betalerLabel(l)}</span>` : ''
      }${uitstroomBadge(l)}
            </button>
            <button class="mini-x" data-del="${l.id}" title="Leerling verwijderen">✕</button>
          </div>
        </th>
        ${cellenVoor(l)}
        <td class="notitie-cel" data-leerling="${l.id}">${notitieCelInhoud(l.id)}</td>
      </tr>`
    )
    .join('');

  root.innerHTML = `
    <header class="page-head">
      <div class="page-head-rij">
        <h1>Groep ${groep.naam}</h1>
        <button type="button" class="btn btn-ghost" id="bulk-btn">Bulk betaald</button>
      </div>
      <p class="muted">${leerlingen.length} leerling(en) · schooljaar ${schooljaar.naam} ·
        <span class="legenda"><span class="stip betaald"></span> betaald</span>
        <span class="legenda"><span class="swatch voor-instroom"></span> vóór instroom / uitgestroomd</span>
        <span class="legenda"><span class="swatch uitgesloten"></span> uitgesloten</span>
        <span class="legenda"><span class="swatch regeling"></span> regeling</span></p>
    </header>

    <div class="tabel-wrap">
      <table class="overzicht-tabel">
        <thead>
          <tr>
            <th class="hoek">
              <div class="hoek-inhoud">
                <span>Leerling</span>
                <button class="kebab" id="kebab" title="Leerling toevoegen" aria-label="Menu">⋮</button>
              </div>
            </th>
            ${maandKoppen}
            <th class="notitie-kop">Notitie</th>
          </tr>
        </thead>
        <tbody>
          ${
            leerlingen.length
              ? `<tr class="maand-totaal-rij">
                   <th class="groep-cel totaal-label" scope="row">Binnengekomen</th>
                   ${totaalCellen}
                   <td class="cel"></td>
                 </tr>${leerlingRijen}`
              : `<tr><td class="cel" colspan="${MAANDEN.length + 2}" style="text-align:left;padding:14px">Nog geen leerlingen. Voeg toe via de ⋮ hierboven of via <a href="#/import">EDEX</a>.</td></tr>`
          }
        </tbody>
      </table>
    </div>

    <div class="popover" id="add-popover" hidden>
      <form id="leerling-form" class="popover-form">
        <strong>Leerling toevoegen</strong>
        <label>Voornaam
          <input type="text" id="voornaam" required maxlength="60" placeholder="bijv. Sanne" />
        </label>
        <label>Achternaam
          <input type="text" id="achternaam" maxlength="60" placeholder="bijv. de Vries" />
        </label>
        <button type="submit" class="btn btn-primary">Toevoegen</button>
      </form>
    </div>

    <div class="bulk-balk" id="bulk-balk" hidden>
      <span class="bulk-info" id="bulk-info">Niets geselecteerd</span>
      <div class="bulk-acties">
        <button type="button" class="btn btn-primary" id="bulk-betaald">Markeer betaald</button>
        <button type="button" class="btn btn-ghost" id="bulk-open">Zet op € 0,00</button>
        <button type="button" class="btn btn-ghost btn-danger" id="bulk-wis">Betaling wissen</button>
        <button type="button" class="btn btn-ghost" id="bulk-stop">Klaar</button>
      </div>
    </div>
  `;

  // Dropdown (⋮) voor toevoegen
  const kebab = root.querySelector('#kebab');
  const pop = root.querySelector('#add-popover');
  kebab.addEventListener('click', () => {
    const r = kebab.getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.left = `${Math.max(12, r.right - 240)}px`;
    pop.hidden = false;
    root.querySelector('#voornaam').focus();
  });
  pop.addEventListener('focusout', (e) => {
    if (!pop.contains(e.relatedTarget)) pop.hidden = true;
  });
  pop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      pop.hidden = true;
      kebab.focus();
    }
  });

  root.querySelector('#leerling-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const voornaam = root.querySelector('#voornaam').value.trim();
    const achternaam = root.querySelector('#achternaam').value.trim();
    if (!voornaam) return;
    const enc = await encryptText(JSON.stringify({ v: voornaam, a: achternaam }));
    await insertLeerlingen([{ groep_id: id, enc_naam: enc.ct, iv: enc.iv }]);
    await renderGroep(root, id);
  });

  // Verwijderen
  root.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const naam = btn.closest('tr').querySelector('.ll-naam').textContent.trim();
      if (window.confirm(`Leerling "${naam}" verwijderen?`)) {
        await deleteLeerling(btn.dataset.del);
        await renderGroep(root, id);
      }
    });
  });

  // --- Uitvouwmenu per leerling (instroom / maanden uitsluiten) -----------
  let menuEl = null;
  function sluitMenu() {
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
  }

  // Werkt de arcering + tooltip van één leerling-rij live bij (zonder her-render).
  function pasArceringToe(l) {
    for (let m = 1; m <= MAANDEN.length; m++) {
      const td = root.querySelector(`td[data-leerling="${l.id}"][data-maand="${m}"]`);
      if (!td) continue;
      td.classList.remove('voor-instroom', 'na-uitstroom', 'uitgesloten', 'regeling');
      td.removeAttribute('title');
      const st = celStatus(l, m);
      if (st.klasse) td.classList.add(st.klasse);
      if (st.title) td.title = st.title;
    }
  }

  function menuHtml(l) {
    // "Vanaf begin" wordt als 1 (Aug/sept) opgeslagen, niet als leeg: een lege
    // instroommaand vult de EDEX-import zelf in, een bewuste keuze niet.
    const instroomOpties = [
      `<label class="menu-optie"><input type="radio" name="instroom-${l.id}" value="1"${
        !l.instroom_maand || l.instroom_maand === 1 ? ' checked' : ''
      }> Vanaf begin</label>`,
      ...MAANDEN.slice(1).map(
        (m, i) =>
          `<label class="menu-optie"><input type="radio" name="instroom-${l.id}" value="${i + 2}"${
            l.instroom_maand === i + 2 ? ' checked' : ''
          }> ${m}</label>`
      ),
    ].join('');
    const uitstroomOpties = [
      `<label class="menu-optie"><input type="radio" name="uitstroom-${l.id}" value=""${
        !l.uitstroom_maand ? ' checked' : ''
      }> Zit nog op school</label>`,
      ...MAANDEN.map(
        (m, i) =>
          `<label class="menu-optie"><input type="radio" name="uitstroom-${l.id}" value="${i + 1}"${
            l.uitstroom_maand === i + 1 ? ' checked' : ''
          }> ${m}</label>`
      ),
    ].join('');
    const uitsluitOpties =
      `<label class="menu-optie"><input type="checkbox" class="alle-maanden"> <strong>Alle maanden</strong></label>` +
      `<hr class="menu-scheiding" />` +
      MAANDEN.map(
        (m, i) =>
          `<label class="menu-optie"><input type="checkbox" class="maand-cb" value="${i + 1}"${
            (l.uitgesloten_maanden || []).includes(i + 1) ? ' checked' : ''
          }> ${m}</label>`
      ).join('');

    const reg = l.regelingenPlain || {};
    const regelingOpties = MAANDEN.map((m, i) => {
      const maand = i + 1;
      const heeft = Object.prototype.hasOwnProperty.call(reg, String(maand));
      return `<div class="reg-rij">
        <label class="menu-optie"><input type="checkbox" class="reg-cb" value="${maand}"${
        heeft ? ' checked' : ''
      }> ${m}</label>
        <input type="text" class="reg-opm" data-maand="${maand}" placeholder="opmerking"
               value="${escapeAttr(heeft ? reg[String(maand)] : '')}"${heeft ? '' : ' disabled'} />
      </div>`;
    }).join('');

    const uitgeslotenAan = l.leergeld || (l.uitgesloten_maanden || []).includes(huidigMaand);
    return `
      <label class="menu-uitgesloten" title="${
        l.leergeld
          ? `Automatisch: betaald via ${betalerLabel(l).toLowerCase()}`
          : 'Sluit deze leerling uit voor de huidige maand'
      }">
        <span>Uitgesloten <span class="muted">(${MAANDEN[huidigMaand - 1]})</span></span>
        <input type="checkbox" class="uitgesloten-cb"${uitgeslotenAan ? ' checked' : ''}${
      l.leergeld ? ' disabled' : ''
    } />
      </label>
      <div class="menu-sectie">
        <button type="button" class="menu-kop" data-sectie="naam">Naam wijzigen <span>▾</span></button>
        <div class="menu-inhoud" data-inhoud="naam" hidden>
          <label class="menu-veld">Voornaam
            <input type="text" class="naam-voornaam" maxlength="60" value="${escapeAttr(l.voornaam)}" />
          </label>
          <label class="menu-veld">Achternaam
            <input type="text" class="naam-achternaam" maxlength="60" value="${escapeAttr(l.achternaam)}" />
          </label>
          <button type="button" class="btn btn-primary naam-opslaan">Opslaan</button>
        </div>
      </div>
      <div class="menu-sectie">
        <button type="button" class="menu-kop" data-sectie="instroom">Instroom vanaf <span>▾</span></button>
        <div class="menu-inhoud" data-inhoud="instroom" hidden>${instroomOpties}</div>
      </div>
      <div class="menu-sectie">
        <button type="button" class="menu-kop" data-sectie="uitstroom">Uitgestroomd vanaf <span>▾</span></button>
        <div class="menu-inhoud" data-inhoud="uitstroom" hidden>
          <p class="menu-hint">Eerste maand waarin de leerling niet meer op school zit.</p>
          ${uitstroomOpties}
        </div>
      </div>
      <div class="menu-sectie">
        <button type="button" class="menu-kop" data-sectie="uitsluiten">Maanden uitsluiten <span>▾</span></button>
        <div class="menu-inhoud" data-inhoud="uitsluiten" hidden>${uitsluitOpties}</div>
      </div>
      <div class="menu-sectie">
        <button type="button" class="menu-kop" data-sectie="regeling">Regeling <span>▾</span></button>
        <div class="menu-inhoud" data-inhoud="regeling" hidden>${regelingOpties}</div>
      </div>`;
  }

  function openMenu(l, knop) {
    sluitMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'leerling-menu';
    menuEl.tabIndex = -1;
    menuEl.innerHTML = menuHtml(l);
    document.body.appendChild(menuEl);

    // Houdt het menu binnen het scherm (opent naar boven als het niet past).
    function positioneer() {
      const r = knop.getBoundingClientRect();
      const marge = 8;
      const h = menuEl.offsetHeight;
      let top = r.bottom + 4;
      if (top + h > window.innerHeight - marge) {
        top = Math.max(marge, window.innerHeight - marge - h);
      }
      menuEl.style.top = `${top}px`;
      menuEl.style.left = `${Math.min(r.left, window.innerWidth - 256)}px`;
    }
    positioneer();

    // Accordion
    menuEl.querySelectorAll('.menu-kop').forEach((kop) => {
      kop.addEventListener('click', () => {
        const inh = menuEl.querySelector(`[data-inhoud="${kop.dataset.sectie}"]`);
        inh.hidden = !inh.hidden;
        positioneer();
      });
    });

    // Naam wijzigen (versleuteld opslaan)
    menuEl.querySelector('.naam-opslaan').addEventListener('click', async () => {
      const voornaam = menuEl.querySelector('.naam-voornaam').value.trim();
      const achternaam = menuEl.querySelector('.naam-achternaam').value.trim();
      if (!voornaam) return;
      try {
        const enc = await encryptText(JSON.stringify({ v: voornaam, a: achternaam }));
        await updateLeerling(l.id, { enc_naam: enc.ct, iv: enc.iv });
        sluitMenu();
        await renderGroep(root, id);
      } catch (e) {
        console.error(e);
      }
    });

    // Instroom (radio)
    menuEl.querySelectorAll(`input[name="instroom-${l.id}"]`).forEach((radio) => {
      radio.addEventListener('change', async () => {
        l.instroom_maand = radio.value === '' ? null : Number(radio.value);
        pasArceringToe(l);
        try {
          await updateLeerling(l.id, { instroom_maand: l.instroom_maand });
        } catch (e) {
          console.error(e);
        }
      });
    });

    // Uitstroom (radio)
    menuEl.querySelectorAll(`input[name="uitstroom-${l.id}"]`).forEach((radio) => {
      radio.addEventListener('change', async () => {
        l.uitstroom_maand = radio.value === '' ? null : Number(radio.value);
        pasArceringToe(l);
        const rij = root.querySelector(`tr[data-rij="${l.id}"] .leerling-knop`);
        rij?.querySelector('.uitstroom-badge')?.remove();
        rij?.insertAdjacentHTML('beforeend', uitstroomBadge(l));
        try {
          await updateLeerling(l.id, { uitstroom_maand: l.uitstroom_maand });
        } catch (e) {
          console.error(e);
        }
      });
    });

    // Maanden uitsluiten (checkboxes + "Alle maanden" + snel-vinkje huidige maand)
    const alleCb = menuEl.querySelector('.alle-maanden');
    const maandCbs = [...menuEl.querySelectorAll('.maand-cb')];
    const uitgeslotenCb = menuEl.querySelector('.uitgesloten-cb');
    function syncUitsluiten() {
      l.uitgesloten_maanden = maandCbs
        .filter((c) => c.checked)
        .map((c) => Number(c.value))
        .sort((a, b) => a - b);
      alleCb.checked = maandCbs.every((c) => c.checked);
      if (uitgeslotenCb && !l.leergeld) {
        uitgeslotenCb.checked = l.uitgesloten_maanden.includes(huidigMaand);
      }
      pasArceringToe(l);
      updateLeerling(l.id, { uitgesloten_maanden: l.uitgesloten_maanden }).catch((e) =>
        console.error(e)
      );
    }
    alleCb.checked = maandCbs.every((c) => c.checked);
    alleCb.addEventListener('change', () => {
      maandCbs.forEach((c) => (c.checked = alleCb.checked));
      syncUitsluiten();
    });
    maandCbs.forEach((cb) => cb.addEventListener('change', syncUitsluiten));

    // "Uitgesloten"-vinkje = huidige maand in/uit de uitgesloten maanden.
    if (uitgeslotenCb && !l.leergeld) {
      uitgeslotenCb.addEventListener('change', () => {
        const maandCb = maandCbs.find((c) => Number(c.value) === huidigMaand);
        if (maandCb) maandCb.checked = uitgeslotenCb.checked;
        syncUitsluiten();
      });
    }

    // Regeling (checkbox per maand + opmerking) — opmerking wordt versleuteld opgeslagen.
    const regCbs = [...menuEl.querySelectorAll('.reg-cb')];
    function syncRegeling() {
      const plain = {};
      regCbs.forEach((cb) => {
        const opm = menuEl.querySelector(`.reg-opm[data-maand="${cb.value}"]`);
        if (cb.checked) plain[cb.value] = (opm?.value || '').trim();
      });
      l.regelingenPlain = plain;
      pasArceringToe(l);
      encryptRegelingen(plain)
        .then((enc) => {
          l.regelingen = enc;
          return updateLeerling(l.id, { regelingen: enc });
        })
        .catch((e) => console.error(e));
    }
    regCbs.forEach((cb) => {
      cb.addEventListener('change', () => {
        const opm = menuEl.querySelector(`.reg-opm[data-maand="${cb.value}"]`);
        if (opm) opm.disabled = !cb.checked;
        syncRegeling();
      });
    });
    menuEl.querySelectorAll('.reg-opm').forEach((opm) => {
      opm.addEventListener('change', syncRegeling);
    });

    menuEl.addEventListener('focusout', (e) => {
      if (!menuEl.contains(e.relatedTarget)) sluitMenu();
    });
    menuEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        sluitMenu();
        knop.focus();
      }
    });

    menuEl.focus();
  }

  root.querySelectorAll('.leerling-knop').forEach((knop) => {
    knop.addEventListener('click', () => {
      const l = leerlingen.find((x) => x.id === knop.dataset.leerling);
      if (!l) return;
      // In bulkmodus selecteert een klik op de naam de hele rij.
      if (bulkActief) selecteerRij(l);
      else openMenu(l, knop);
    });
  });

  // --- Klik op een bedrag → bewerken / verwijderen -----------------------
  let bedragPop = null;
  function sluitBedragPop() {
    if (bedragPop) {
      bedragPop.remove();
      bedragPop = null;
    }
  }
  async function herrenderMetScroll() {
    const y = root.scrollTop;
    await renderGroep(root, id);
    root.scrollTop = y;
  }

  function openBedragPop(td) {
    sluitBedragPop();
    const leerlingId = td.dataset.leerling;
    const maand = Number(td.dataset.maand);
    const rec = betaalRecord.get(`${leerlingId}:${maand}`);

    bedragPop = document.createElement('div');
    bedragPop.className = 'bedrag-popover';
    bedragPop.tabIndex = -1;
    const bedragVerschuldigd = verschuldigd(maand);
    const alBetaald = rec && Number(rec.bedrag) === bedragVerschuldigd && bedragVerschuldigd > 0;
    bedragPop.innerHTML = `
      <label class="bp-check${bedragVerschuldigd > 0 ? '' : ' uit'}">
        <input type="checkbox" class="bp-betaald"${alBetaald ? ' checked' : ''}${
      bedragVerschuldigd > 0 ? '' : ' disabled'
    } />
        <span>Betaald <strong>${euro.format(bedragVerschuldigd)}</strong></span>
      </label>
      ${
        bedragVerschuldigd > 0
          ? ''
          : '<p class="bp-hint">Geen TSO-dagen ingevuld voor deze maand (zie Overzicht).</p>'
      }
      <label class="bp-veld">Ander bedrag (€)
        <input type="text" class="bp-bedrag" inputmode="decimal" placeholder="0,00"
               value="${rec ? String(rec.bedrag).replace('.', ',') : ''}" />
      </label>
      <div class="bp-acties">
        <button type="button" class="btn btn-primary bp-opslaan">Opslaan</button>
        ${rec ? '<button type="button" class="btn btn-ghost btn-danger bp-verwijder">Verwijderen</button>' : ''}
      </div>`;
    document.body.appendChild(bedragPop);

    const r = td.getBoundingClientRect();
    bedragPop.style.top = `${Math.min(r.bottom + 4, window.innerHeight - 190)}px`;
    bedragPop.style.left = `${Math.min(r.left, window.innerWidth - 212)}px`;

    const inp = bedragPop.querySelector('.bp-bedrag');
    const betaaldCb = bedragPop.querySelector('.bp-betaald');
    // Zonder TSO-dagen is het vinkje uitgeschakeld → dan het bedragveld focussen,
    // anders sluit de popover niet vanzelf bij focusout.
    if (betaaldCb.disabled) {
      inp.focus();
      inp.select();
    } else {
      betaaldCb.focus();
    }

    // Aanvinken = verschuldigd bedrag wegschrijven; uitvinken = betaling wissen.
    betaaldCb.addEventListener('change', async () => {
      try {
        if (betaaldCb.checked) {
          await upsertBetaling(leerlingId, maand, bedragVerschuldigd);
        } else if (rec) {
          await deleteBetaling(rec.id);
        }
      } catch (e) {
        console.error(e);
      }
      sluitBedragPop();
      await herrenderMetScroll();
    });

    bedragPop.addEventListener('focusout', (e) => {
      if (!bedragPop.contains(e.relatedTarget)) sluitBedragPop();
    });
    bedragPop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') sluitBedragPop();
    });

    bedragPop.querySelector('.bp-opslaan').addEventListener('click', async () => {
      const ruw = inp.value.trim();
      const bedrag = parseBedrag(ruw);
      try {
        if (rec) {
          await updateBetaling(rec.id, bedrag);
        } else {
          if (ruw === '') {
            sluitBedragPop();
            return;
          }
          await upsertBetaling(leerlingId, maand, bedrag);
        }
      } catch (e) {
        console.error(e);
      }
      sluitBedragPop();
      await herrenderMetScroll();
    });

    const verwijderKnop = bedragPop.querySelector('.bp-verwijder');
    if (verwijderKnop) {
      verwijderKnop.addEventListener('click', async () => {
        try {
          await deleteBetaling(rec.id);
        } catch (e) {
          console.error(e);
        }
        sluitBedragPop();
        await herrenderMetScroll();
      });
    }
  }

  // --- Notities (logboek per leerling) -----------------------------------

  function ververNotitieCel(leerlingId) {
    const cel = root.querySelector(`.notitie-cel[data-leerling="${leerlingId}"]`);
    if (!cel) return;
    cel.innerHTML = notitieCelInhoud(leerlingId);
  }

  function datumNL(d) {
    const [j, m, dag] = String(d).split('-');
    return dag && m && j ? `${dag}-${m}-${j}` : d;
  }

  async function openNotitieModal(leerlingId) {
    const l = leerlingen.find((x) => x.id === leerlingId);
    const entries = notitiesPerLeerling.get(leerlingId) || [];
    notitiesPerLeerling.set(leerlingId, entries);

    // Ontsleutel de actie-teksten voor weergave.
    for (const e of entries) {
      if (e._actie === undefined) {
        try {
          e._actie = await decryptText(e.enc_actie, e.iv);
        } catch {
          e._actie = '⚠︎ onleesbaar';
        }
      }
    }

    const d = new Date();
    const vandaag = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-card">
        <div class="modal-kop">
          <h2>Notities · ${pseudoniem(l.voornaam, l.achternaam)}</h2>
          <button type="button" class="modal-x" aria-label="Sluiten">✕</button>
        </div>
        <p class="muted" style="margin-top:0">Logboek van contactmomenten (mail, telefoon, enz.).</p>
        <form id="notitie-form" class="notitie-form">
          <input type="date" id="not-datum" value="${vandaag}" />
          <input type="text" id="not-actie" maxlength="300" placeholder="bijv. gebeld — geen gehoor" required />
          <button type="submit" class="btn btn-primary">Toevoegen</button>
        </form>
        <div class="notitie-lijst" id="notitie-lijst"></div>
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

    const lijstEl = overlay.querySelector('#notitie-lijst');
    function tekenLijst() {
      entries.sort((a, b) =>
        a.datum === b.datum
          ? String(b.created_at).localeCompare(String(a.created_at))
          : String(b.datum).localeCompare(String(a.datum))
      );
      lijstEl.innerHTML = entries.length
        ? entries
            .map(
              (e) => `<div class="notitie-rij" data-id="${e.id}">
                <span class="not-datum">${datumNL(e.datum)}</span>
                <span class="not-actie">${escapeAttr(e._actie || '')}</span>
                <button type="button" class="not-del mini-x" title="Verwijderen">✕</button>
              </div>`
            )
            .join('')
        : '<p class="muted">Nog geen notities. Voeg de eerste hierboven toe.</p>';
    }
    tekenLijst();

    overlay.querySelector('#notitie-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const datum = overlay.querySelector('#not-datum').value;
      const actie = overlay.querySelector('#not-actie').value.trim();
      if (!datum || !actie) return;
      try {
        const enc = await encryptText(actie);
        const rec = await addNotitie({ leerling_id: leerlingId, datum, enc_actie: enc.ct, iv: enc.iv });
        rec._actie = actie;
        entries.push(rec);
        overlay.querySelector('#not-actie').value = '';
        tekenLijst();
        ververNotitieCel(leerlingId);
      } catch (err) {
        console.error(err);
      }
    });

    lijstEl.addEventListener('click', async (e) => {
      const del = e.target.closest('.not-del');
      if (!del) return;
      const rij = del.closest('.notitie-rij');
      const idNot = rij.dataset.id;
      const idx = entries.findIndex((x) => x.id === idNot);
      if (idx >= 0) entries.splice(idx, 1);
      tekenLijst();
      ververNotitieCel(leerlingId);
      try {
        await deleteNotitie(idNot);
      } catch (err) {
        console.error(err);
      }
    });

    overlay.querySelector('#not-actie').focus();
  }

  // --- Bulkmodus: meerdere cellen tegelijk afvinken -----------------------

  const selectie = new Set(); // "leerlingId:maand"
  const bulkBtn = root.querySelector('#bulk-btn');
  const bulkBalk = root.querySelector('#bulk-balk');
  const bulkInfo = root.querySelector('#bulk-info');
  const tabel = root.querySelector('.overzicht-tabel');

  const celEl = (leerlingId, maand) =>
    root.querySelector(`td.bedrag-cel[data-leerling="${leerlingId}"][data-maand="${maand}"]`);

  // Cellen waar de leerling die maand sowieso niet hoeft te betalen (leergeld,
  // vóór instroom, regeling of uitgesloten) slaan we over bij kolom/rij-selectie.
  const celMeetelt = (l, maand) => !l.leergeld && !celStatus(l, maand).klasse;

  function werkBalkBij() {
    let totaal = 0;
    for (const sleutel of selectie) totaal += verschuldigd(Number(sleutel.split(':')[1]));
    bulkInfo.textContent = selectie.size
      ? `${selectie.size} cel(len) · ${euro.format(totaal)}`
      : 'Klik cellen aan — of een maandkop of leerlingnaam voor een hele kolom of rij.';
    bulkBalk.querySelectorAll('.bulk-acties .btn').forEach((b) => {
      if (b.id !== 'bulk-stop') b.disabled = selectie.size === 0;
    });
  }

  function zetCel(leerlingId, maand, aan) {
    const sleutel = `${leerlingId}:${maand}`;
    const nieuw = aan === undefined ? !selectie.has(sleutel) : aan;
    if (nieuw) selectie.add(sleutel);
    else selectie.delete(sleutel);
    celEl(leerlingId, maand)?.classList.toggle('geselecteerd', nieuw);
  }

  // Selecteert (of deselecteert) alle relevante cellen van een kolom of rij:
  // is alles al geselecteerd, dan haalt een tweede klik de selectie weg.
  function zetGroepje(paren) {
    if (!paren.length) return;
    const allesAan = paren.every(([lid, m]) => selectie.has(`${lid}:${m}`));
    paren.forEach(([lid, m]) => zetCel(lid, m, !allesAan));
    werkBalkBij();
  }

  function selecteerKolom(maand) {
    zetGroepje(leerlingen.filter((l) => celMeetelt(l, maand)).map((l) => [l.id, maand]));
  }

  function selecteerRij(l) {
    zetGroepje(
      MAANDEN.map((_, i) => i + 1)
        .filter((m) => celMeetelt(l, m))
        .map((m) => [l.id, m])
    );
  }

  function zetBulk(aan) {
    bulkActief = aan;
    tabel.classList.toggle('bulk-modus', aan);
    bulkBalk.hidden = !aan;
    bulkBtn.classList.toggle('actief', aan);
    bulkBtn.textContent = aan ? 'Bulk sluiten' : 'Bulk betaald';
    if (!aan) {
      selectie.forEach((s) => {
        const [lid, m] = s.split(':');
        celEl(lid, Number(m))?.classList.remove('geselecteerd');
      });
      selectie.clear();
    }
    werkBalkBij();
  }

  async function bulkActie(soort) {
    if (!selectie.size) return;
    const rijen = [];
    const teWissen = [];
    let overgeslagen = 0;
    for (const sleutel of selectie) {
      const [leerlingId, m] = sleutel.split(':');
      const maand = Number(m);
      if (soort === 'wis') {
        const rec = betaalRecord.get(sleutel);
        if (rec) teWissen.push(rec.id);
        continue;
      }
      const bedrag = soort === 'open' ? 0 : verschuldigd(maand);
      if (soort === 'betaald' && bedrag <= 0) {
        overgeslagen++;
        continue;
      }
      rijen.push({ leerling_id: leerlingId, maand, bedrag });
    }
    try {
      if (rijen.length) await upsertBetalingen(rijen);
      if (teWissen.length) await deleteBetalingen(teWissen);
    } catch (e) {
      console.error(e);
      window.alert('Opslaan mislukt: ' + (e.message || e));
      return;
    }
    if (overgeslagen) {
      window.alert(
        `${overgeslagen} cel(len) overgeslagen: voor die maand staan nog geen TSO-dagen in het Overzicht.`
      );
    }
    selectie.clear();
    await herrenderMetScroll(); // bulkmodus blijft aan via bulkActief
  }

  bulkBtn.addEventListener('click', () => zetBulk(!bulkActief));
  root.querySelector('#bulk-stop').addEventListener('click', () => zetBulk(false));
  root.querySelector('#bulk-betaald').addEventListener('click', () => bulkActie('betaald'));
  root.querySelector('#bulk-open').addEventListener('click', () => bulkActie('open'));
  root.querySelector('#bulk-wis').addEventListener('click', () => bulkActie('wis'));

  // Klik op een maandkop selecteert die hele kolom (alleen in bulkmodus).
  root.querySelector('.overzicht-tabel thead').addEventListener('click', (e) => {
    if (!bulkActief) return;
    const th = e.target.closest('th.maand');
    if (th) selecteerKolom(Number(th.dataset.maand));
  });

  // Eén gedelegeerde klik-handler voor de hele tabel-body (werkt ook voor
  // dynamisch vervangen notitie-iconen).
  root.querySelector('.overzicht-tabel tbody').addEventListener('click', (e) => {
    const notitieKnop = e.target.closest('.notitie-knop');
    if (notitieKnop) {
      openNotitieModal(notitieKnop.dataset.leerling);
      return;
    }
    const td = e.target.closest('td.bedrag-cel.klikbaar');
    if (!td) return;
    if (bulkActief) {
      zetCel(td.dataset.leerling, Number(td.dataset.maand));
      werkBalkBij();
    } else {
      openBedragPop(td);
    }
  });

  // Bulkmodus overleeft een her-render (na een bulk-actie of celwijziging).
  if (bulkActief) zetBulk(true);
}
