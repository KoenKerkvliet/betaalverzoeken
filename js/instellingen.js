import {
  getInstellingen,
  saveBetaalverzoekTekst,
  getGroepen,
  saveDagprijsSchooljaar,
  renameGroep,
  deleteGroep,
  getVrijeDagen,
  addVrijeDag,
  deleteVrijeDag,
} from './data.js';
import { getHuidigSchooljaar } from './state.js';
import { escapeAttr } from './util.js';
import { mfaIngeschakeld, startEnroll, bevestigEnroll, schakelUit } from './mfa.js';

export async function renderInstellingen(root) {
  const schooljaar = getHuidigSchooljaar();

  if (!schooljaar) {
    root.innerHTML = `
      <header class="page-head"><h1>Instellingen</h1></header>
      <div class="empty-state">Er is nog geen schooljaar. Ga naar
        <a href="#/import">Importeren</a> om een EDEX-bestand in te lezen.</div>`;
    return;
  }

  const groepen = await getGroepen(schooljaar.id);
  const { betaalverzoek_tekst: betaalverzoekTekst } = await getInstellingen();

  // Vrije dagen die (deels) in dit schooljaar vallen (1 aug t/m 31 jul).
  const startJaar = Number(String(schooljaar.naam).match(/(\d{4})/)?.[1]);
  const jaarVan = startJaar ? `${startJaar}-08-01` : '0000-01-01';
  const jaarTot = startJaar ? `${startJaar + 1}-07-31` : '9999-12-31';
  const vrijeDagen = (await getVrijeDagen()).filter((d) => d.tot >= jaarVan && d.van <= jaarTot);

  root.innerHTML = `
    <header class="page-head">
      <h1>Instellingen</h1>
      <p class="muted">Schooljaar ${schooljaar.naam}</p>
    </header>

    <section class="kaart">
      <h2>TSO-kosten</h2>
      <p class="muted">Kosten voor één TSO-dag in schooljaar ${schooljaar.naam}. Elk schooljaar heeft een eigen prijs.</p>
      <form id="prijs-form" class="inline-form">
        <label>
          Prijs per dag (€)
          <input type="number" id="dagprijs" min="0" step="0.01" value="${Number(
            schooljaar.tso_dagprijs
          ).toFixed(2)}" required />
        </label>
        <button type="submit" class="btn btn-primary">Opslaan</button>
        <span id="prijs-status" class="save-status"></span>
      </form>
    </section>

    <section class="kaart">
      <h2>Betaalverzoek-tekst</h2>
      <p class="muted">Deze tekst kopieer je op het Overzicht met de envelop boven een maand. Plaatshouders worden automatisch ingevuld: <code>{jaar}</code> (bijv. 2026), <code>{maand}</code> (bijv. augustus / september), <code>{groep}</code> (groep 1 of groep 2-8), <code>{dagen}</code> (aantal TSO-dagen) en <code>{bedrag}</code> (bijv. € 28,00).</p>
      <form id="tekst-form">
        <textarea id="betaalverzoek-tekst" class="tekst-sjabloon" rows="10">${escapeAttr(
          betaalverzoekTekst || ''
        )}</textarea>
        <div class="inline-form">
          <button type="submit" class="btn btn-primary">Opslaan</button>
          <span id="tekst-status" class="save-status"></span>
        </div>
      </form>
    </section>

    <section class="kaart">
      <h2>Vrije dagen <span class="muted">· ${vrijeDagen.length}</span></h2>
      <p class="muted">Vakanties, studiedagen en vrije middagen in schooljaar ${schooljaar.naam}: dagen zonder TSO.
        De EDEX-import gebruikt dit om te bepalen of een kind vanaf de eerste TSO-dag van een maand op school zit;
        dan betaalt het die maand mee. Begint het later in de maand, dan is die maand gratis.
        Weekenden tellen nooit mee en voor groep 1 ook de vrijdag niet.</p>
      <ul class="groep-lijst" id="vrije-dagen-lijst">
        ${vrijeDagen.map(vrijeDagRij).join('') || '<li class="muted">Nog geen vrije dagen voor dit schooljaar.</li>'}
      </ul>
      <form id="vrij-form" class="inline-form">
        <label>Van <input type="date" id="vrij-van" required /></label>
        <label>Tot en met <input type="date" id="vrij-tot" /></label>
        <label>Omschrijving <input type="text" id="vrij-oms" placeholder="bijv. Studiedag" /></label>
        <button type="submit" class="btn btn-primary">Toevoegen</button>
        <span id="vrij-status" class="save-status"></span>
      </form>
    </section>

    <section class="kaart">
      <h2>Groepen</h2>
      <p class="muted">Groepen komen uit de EDEX-import (<a href="#/import">Importeren</a>). Je kunt ze hier hernoemen of verwijderen.</p>

      <ul class="groep-lijst" id="groep-lijst">
        ${groepen.map(groepRij).join('') || '<li class="muted">Nog geen groepen. Importeer een EDEX-bestand.</li>'}
      </ul>
    </section>

    <section class="kaart">
      <h2>Tweestapsverificatie (2FA)</h2>
      <div id="mfa-inhoud"><p class="muted">Laden…</p></div>
    </section>
  `;

  bouwMfaSectie(root.querySelector('#mfa-inhoud'));

  // --- Dagprijs (per schooljaar) -----------------------------------------
  const prijsForm = root.querySelector('#prijs-form');
  const prijsStatus = root.querySelector('#prijs-status');
  prijsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const prijs = Number(root.querySelector('#dagprijs').value);
    try {
      await saveDagprijsSchooljaar(schooljaar.id, prijs);
      schooljaar.tso_dagprijs = prijs; // lokaal bijwerken
      prijsStatus.textContent = 'Opgeslagen ✓';
      prijsStatus.classList.add('zichtbaar');
      setTimeout(() => prijsStatus.classList.remove('zichtbaar'), 1500);
    } catch (err) {
      console.error(err);
      prijsStatus.textContent = 'Opslaan mislukt';
    }
  });

  // --- Betaalverzoek-tekst -----------------------------------------------
  const tekstStatus = root.querySelector('#tekst-status');
  root.querySelector('#tekst-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const tekst = root.querySelector('#betaalverzoek-tekst').value.trim();
    try {
      await saveBetaalverzoekTekst(tekst || null);
      tekstStatus.textContent = 'Opgeslagen ✓';
      tekstStatus.classList.remove('fout');
      tekstStatus.classList.add('zichtbaar');
      setTimeout(() => tekstStatus.classList.remove('zichtbaar'), 1500);
    } catch (err) {
      console.error(err);
      tekstStatus.textContent = 'Opslaan mislukt';
      tekstStatus.classList.add('zichtbaar', 'fout');
    }
  });

  // --- Vrije dagen --------------------------------------------------------
  const vrijStatus = root.querySelector('#vrij-status');
  root.querySelector('#vrij-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const van = root.querySelector('#vrij-van').value;
    const tot = root.querySelector('#vrij-tot').value || van;
    const oms = root.querySelector('#vrij-oms').value.trim();
    if (!van) return;
    if (tot < van) {
      vrijStatus.textContent = '"Tot en met" ligt vóór "Van"';
      vrijStatus.classList.add('zichtbaar', 'fout');
      return;
    }
    try {
      await addVrijeDag(van, tot, oms);
      await renderInstellingen(root);
    } catch (err) {
      console.error(err);
      vrijStatus.textContent = 'Opslaan mislukt';
      vrijStatus.classList.add('zichtbaar', 'fout');
    }
  });

  root.querySelectorAll('[data-vrij-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const li = btn.closest('li');
      if (!window.confirm(`"${li.querySelector('.groep-naam').textContent}" verwijderen?`)) return;
      try {
        await deleteVrijeDag(li.dataset.id);
        await renderInstellingen(root);
      } catch (err) {
        console.error(err);
      }
    });
  });

  // --- Groep hernoemen / verwijderen -------------------------------------
  root.querySelectorAll('[data-rename]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const li = btn.closest('li');
      const id = li.dataset.id;
      const huidig = li.querySelector('.groep-naam').textContent;
      const nieuw = window.prompt('Nieuwe naam voor deze groep:', huidig);
      if (nieuw && nieuw.trim() && nieuw.trim() !== huidig) {
        await renameGroep(id, nieuw.trim());
        await renderInstellingen(root);
      }
    });
  });

  root.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const li = btn.closest('li');
      const id = li.dataset.id;
      const naam = li.querySelector('.groep-naam').textContent;
      if (
        window.confirm(
          `Groep "${naam}" verwijderen? De TSO-dagen én leerlingen van deze groep worden ook verwijderd.`
        )
      ) {
        await deleteGroep(id);
        await renderInstellingen(root);
      }
    });
  });
}

function qrHtml(qr) {
  const s = String(qr || '');
  // Supabase geeft de QR als SVG-data-URI met onge-escapete quotes; render die
  // inline. Alleen een echte (base64) data-URI zonder <svg> gaat via <img>.
  const svgIdx = s.indexOf('<svg');
  if (svgIdx !== -1) return s.slice(svgIdx);
  return `<img class="mfa-qr" src="${s}" alt="QR-code" />`;
}

async function bouwMfaSectie(container) {
  let status;
  try {
    status = await mfaIngeschakeld();
  } catch {
    container.innerHTML = '<p class="msg error">Kon de 2FA-status niet laden.</p>';
    return;
  }

  if (status.enrolled) {
    container.innerHTML = `
      <p class="mfa-aan">✔ Tweestapsverificatie staat <strong>aan</strong>. Bij het inloggen vraagt de app na je wachtwoord een code uit je authenticator-app.</p>
      <button type="button" class="btn btn-ghost btn-danger" id="mfa-uit">Uitschakelen</button>`;
    container.querySelector('#mfa-uit').addEventListener('click', async () => {
      if (!window.confirm('Tweestapsverificatie uitschakelen? Je logt daarna weer alleen met je wachtwoord in.')) return;
      try {
        await schakelUit(status.factorId);
      } catch (e) {
        console.error(e);
      }
      bouwMfaSectie(container);
    });
    return;
  }

  container.innerHTML = `
    <p class="muted">Beveilig het inloggen met een authenticator-app (Google Authenticator, Microsoft Authenticator, Authy, 1Password, …). Naast je wachtwoord vraagt de app dan een 6-cijferige code.</p>
    <button type="button" class="btn btn-primary" id="mfa-start">2FA instellen</button>`;

  container.querySelector('#mfa-start').addEventListener('click', async () => {
    let enroll;
    try {
      enroll = await startEnroll();
    } catch (e) {
      console.error(e);
      container.querySelector('#mfa-start').insertAdjacentHTML(
        'afterend',
        '<p class="msg error">Instellen mislukt. Probeer het opnieuw.</p>'
      );
      return;
    }

    container.innerHTML = `
      <p class="muted">1. Scan deze QR-code met je authenticator-app (of voer de sleutel handmatig in).</p>
      <div class="mfa-enroll">
        <div class="mfa-qr-wrap">${qrHtml(enroll.qr)}</div>
        <div class="mfa-secret">
          <span class="muted">Handmatige sleutel</span>
          <code>${enroll.secret}</code>
          <span class="muted" style="font-size:12px">Bewaar deze in je wachtwoordkluis als back-up.</span>
        </div>
      </div>
      <p class="muted">2. Voer de 6-cijferige code uit de app in om te bevestigen.</p>
      <form id="mfa-bevestig-form" class="inline-form">
        <label>Code
          <input type="text" id="mfa-enroll-code" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="one-time-code" />
        </label>
        <button type="submit" class="btn btn-primary">Bevestigen</button>
        <button type="button" class="btn btn-ghost" id="mfa-annuleer">Annuleren</button>
        <span id="mfa-enroll-msg" class="msg"></span>
      </form>`;

    const codeInp = container.querySelector('#mfa-enroll-code');
    codeInp.focus();
    codeInp.addEventListener('input', () => {
      codeInp.value = codeInp.value.replace(/\D/g, '').slice(0, 6);
    });
    container.querySelector('#mfa-annuleer').addEventListener('click', () => bouwMfaSectie(container));
    container.querySelector('#mfa-bevestig-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msg = container.querySelector('#mfa-enroll-msg');
      try {
        await bevestigEnroll(enroll.factorId, codeInp.value.trim());
        bouwMfaSectie(container);
      } catch (err) {
        console.error(err);
        msg.textContent = 'Onjuiste code, probeer opnieuw.';
        msg.className = 'msg error';
      }
    });
  });
}

function datumNl(iso) {
  return new Date(`${iso}T12:00:00`).toLocaleDateString('nl-NL', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function vrijeDagRij(d) {
  const periode = d.van === d.tot ? datumNl(d.van) : `${datumNl(d.van)} t/m ${datumNl(d.tot)}`;
  return `
    <li data-id="${d.id}">
      <span class="groep-naam">${escapeAttr(periode)}${d.omschrijving ? ` · ${escapeAttr(d.omschrijving)}` : ''}</span>
      <span class="groep-acties">
        <button class="btn btn-ghost btn-danger" data-vrij-delete title="Verwijderen">Verwijderen</button>
      </span>
    </li>`;
}

function groepRij(g) {
  return `
    <li data-id="${g.id}">
      <span class="groep-naam">${g.naam}</span>
      <span class="groep-acties">
        <button class="btn btn-ghost" data-rename title="Naam wijzigen">Hernoemen</button>
        <button class="btn btn-ghost btn-danger" data-delete title="Verwijderen">Verwijderen</button>
      </span>
    </li>`;
}
