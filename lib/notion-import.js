import { normalizeGuestPayload, slugifyGuestName } from './validation.js';

/**
 * Known alias mappings from Notion row names (lowercased, normalized) to existing
 * site guest slugs where the site uses a married name, real name, or household slug.
 */
const KNOWN_NAME_ALIASES = new Map([
  ['julie el bard', 'julie-giammalva'],
  ['abue', 'abue'],
  ['grandma randel', 'san-diego'],
  ['caroline crawford', 'san-diego'],
  ['gwenyth dahlke', 'dahlkes'],
  ['gwyneth dahlke', 'dahlkes'],
  ['natalya klass', 'klass'],
  ['jordan fitzpatrick & briane kenner', 'tugs'],
  ['jeremy feliciano & naty contreras', 'jeremy-naty']
]);

/**
 * RFC-4180 compliant CSV parser supporting multi-line quoted fields and BOM headers.
 */
export function parseNotionCsv(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      // Ignore CR; LF terminates the row.
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.trim() !== ''));
  if (nonEmpty.length === 0) return [];

  const headers = nonEmpty[0].map((h) => h.replace(/^\uFEFF/, '').trim());
  return nonEmpty.slice(1).map((cols) => {
    const record = {};
    headers.forEach((header, idx) => {
      record[header] = (cols[idx] ?? '').trim();
    });
    return record;
  });
}

export function cleanMultilineAddress(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 500);
}

export function normalizeSide(raw) {
  const parts = String(raw ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  const lower = new Set(parts.map((p) => p.toLowerCase()));
  if (lower.has('ethan') && lower.has('holly')) {
    return 'Ethan & Holly';
  }
  return parts.join(' & ');
}

export function derivePartyGroup(category, familySide) {
  const cat = String(category ?? '').trim();
  const side = normalizeSide(familySide);
  if (!cat && !side) return '';
  if (cat === 'Family') {
    if (side === 'Ethan') return "Ethan's Family";
    if (side === 'Holly') return "Holly's Family";
    return 'Family';
  }
  if (cat === 'Friend') {
    if (side === 'Ethan') return "Ethan's Friends";
    if (side === 'Holly') return "Holly's Friends";
    if (side === 'Ethan & Holly') return 'Mutual Friends';
    return 'Friends';
  }
  return side ? `${side} · ${cat}` : cat;
}

function normalizeLookupName(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseCsvList(raw) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseYesFlag(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'yes';
}

function parseNotionRow(raw) {
  const name = String(raw.Name ?? '').trim();
  const invitedList = parseCsvList(raw['Invited To']);
  const invitedLower = new Set(invitedList.map((item) => item.toLowerCase()));
  const rawLikelihood = String(raw['Likelihood of Coming to SLEP'] ?? '').trim();
  const parsedLikelihood = rawLikelihood ? Number(rawLikelihood) : null;

  return {
    rawName: name,
    address: cleanMultilineAddress(raw.Address),
    category: String(raw.Category ?? '').trim(),
    family_side: normalizeSide(raw['Side of Family']),
    plus_one_raw: String(raw['Plus One?'] ?? '').trim(),
    plus_one: parseYesFlag(raw['Plus One?']),
    save_the_date_sent: parseYesFlag(raw['Sent Save the Date?']),
    save_the_date_method: parseCsvList(raw['Save the Date Method of Sending']).join(', '),
    bach_invited: invitedLower.has('bachelor(ette) party'),
    rehearsal_invited: invitedLower.has('rehearsal dinner'),
    farewell_invited: invitedLower.has('farewell party'),
    slep_invited: invitedLower.has('super late engagement party'),
    slep_std_sent: parseYesFlag(raw['SLEP STD Sent']),
    slep_rsvp_status: String(raw['SLEP RSVP Status'] ?? '').trim(),
    slep_likelihood:
      Number.isInteger(parsedLikelihood) && parsedLikelihood >= 1 && parsedLikelihood <= 10
        ? parsedLikelihood
        : null
  };
}

function matchNotionRowToGuest(parsedRow, existingGuests) {
  const normalizedName = normalizeLookupName(parsedRow.rawName);
  const slugCandidate = slugifyGuestName(parsedRow.rawName);

  // 1. Exact slug or known alias match
  const aliasSlug = KNOWN_NAME_ALIASES.get(normalizedName);
  if (aliasSlug) {
    const byAlias = existingGuests.find((g) => g.slug === aliasSlug);
    if (byAlias) return byAlias;
  }

  const bySlug = existingGuests.find((g) => g.slug === slugCandidate);
  if (bySlug) return bySlug;

  // 2. Exact guest name match (normalized)
  const byName = existingGuests.find((g) => normalizeLookupName(g.name) === normalizedName);
  if (byName) return byName;

  // 3. Match against any member inside a couple/group invite
  const byMember = existingGuests.find(
    (g) =>
      Array.isArray(g.members) &&
      g.members.some((member) => normalizeLookupName(member) === normalizedName)
  );
  if (byMember) return byMember;

  return null;
}

function dedupeMethods(rows) {
  const seen = new Set();
  const ordered = [];
  for (const r of rows) {
    for (const part of parseCsvList(r.save_the_date_method)) {
      const key = part.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(part);
      }
    }
  }
  return ordered.join(', ');
}

function buildGroupNuanceNote(existingGuest, rows) {
  if (rows.length <= 1) return '';
  const notes = [];

  // Check if only a subset of members were invited to Farewell Party or SLEP
  const extraSpecs = rows.filter((r) => r.farewell_invited || r.slep_invited);
  if (extraSpecs.length > 0 && extraSpecs.length < rows.length) {
    const detailParts = extraSpecs.map((r) => {
      const evs = [];
      if (r.farewell_invited) evs.push('Farewell Party');
      if (r.slep_invited) {
        evs.push(r.slep_likelihood ? `SLEP (${r.slep_likelihood}/10)` : 'SLEP');
      }
      return `${r.rawName}: ${evs.join(' & ')}`;
    });
    notes.push(`Notion per-person events — ${detailParts.join('; ')}.`);
  }

  // Check if Save the Date sent status differed across members of the group
  const sentMembers = rows.filter((r) => r.save_the_date_sent).map((r) => r.rawName.split(' ')[0]);
  const unsentMembers = rows.filter((r) => !r.save_the_date_sent).map((r) => r.rawName.split(' ')[0]);
  if (sentMembers.length > 0 && unsentMembers.length > 0) {
    notes.push(
      `Notion Save the Date — Sent to ${sentMembers.join(', ')}; not sent to ${unsentMembers.join(', ')}.`
    );
  }

  return notes.join(' ');
}

function appendNoteIfMissing(existingNotes, addition) {
  const base = String(existingNotes ?? '').trim();
  const extra = String(addition ?? '').trim();
  if (!extra) return base;
  if (!base) return extra;
  if (base.includes(extra)) return base;
  return `${base}\n${extra}`.slice(0, 2000);
}

/**
 * Plans a conflict-safe merge of Notion CSV rows into existing site guest records.
 * Whenever the site and Notion conflict, the site's data ALWAYS wins:
 *   - Existing site name, slug, members, email, phone, invite_sent, wedding_invited,
 *     wedding_plus_one, bach_invited, bach_plus_one are NEVER overwritten.
 *   - Existing non-empty address, party_group, category, family_side, save_the_date_method,
 *     slep_rsvp_status, slep_likelihood, and notes are preserved.
 *   - If a guest is explicitly uninvited from the Wedding on the site (wedding_invited === false),
 *     wedding-weekend events (rehearsal_invited, farewell_invited) stay false.
 *   - Unmatched Notion rows (new people not yet on the site) are queued for creation.
 */
export function planNotionGuestImport(csvText, existingGuests) {
  const rawRows = parseNotionCsv(csvText);
  const parsedRows = rawRows.map(parseNotionRow).filter((r) => r.rawName);

  const groupedByGuestId = new Map();
  const unmatchedRows = [];

  for (const row of parsedRows) {
    const matched = matchNotionRowToGuest(row, existingGuests);
    if (matched) {
      if (!groupedByGuestId.has(matched.id)) {
        groupedByGuestId.set(matched.id, { guest: matched, rows: [] });
      }
      groupedByGuestId.get(matched.id).rows.push(row);
    } else {
      unmatchedRows.push(row);
    }
  }

  const updates = [];
  const conflictsPreserved = [];

  for (const { guest, rows } of groupedByGuestId.values()) {
    const notionAddress = rows.map((r) => r.address).find(Boolean) || '';
    const notionCategory = rows.map((r) => r.category).find(Boolean) || '';
    const notionSides = [...new Set(rows.map((r) => r.family_side).filter(Boolean))];
    const notionSide =
      notionSides.length > 1
        ? normalizeSide(notionSides.join(', '))
        : notionSides[0] || '';
    const derivedGroup = derivePartyGroup(notionCategory, notionSide);

    const notionStdSent = rows.some((r) => r.save_the_date_sent);
    const notionStdMethod = dedupeMethods(rows);
    const notionBach = rows.some((r) => r.bach_invited);
    const notionPlusOne = rows.some((r) => r.plus_one);
    const notionRehearsal = rows.some((r) => r.rehearsal_invited);
    const notionFarewell = rows.some((r) => r.farewell_invited);
    const notionSlepInvited = rows.some((r) => r.slep_invited);
    const notionSlepStdSent = rows.some((r) => r.slep_std_sent);
    const notionSlepStatus = rows.map((r) => r.slep_rsvp_status).find(Boolean) || '';
    const notionLikelihoods = rows.map((r) => r.slep_likelihood).filter((n) => n !== null);
    const notionSlepLikelihood = notionLikelihoods.length > 0 ? Math.max(...notionLikelihoods) : null;

    // Record conflicts where existing site data explicitly won
    const siteConflicts = [];
    if (rows.length === 1 && rows[0].rawName !== guest.name) {
      siteConflicts.push(`name (kept "${guest.name}" over "${rows[0].rawName}")`);
    }
    if (!guest.wedding_invited) {
      siteConflicts.push('wedding_invited (kept false / uninvited on site)');
    }
    if (Boolean(guest.wedding_plus_one) !== notionPlusOne) {
      siteConflicts.push(`wedding_plus_one (kept ${Boolean(guest.wedding_plus_one)} over Notion ${notionPlusOne})`);
    }
    if (Boolean(guest.bach_invited) !== notionBach) {
      siteConflicts.push(`bach_invited (kept ${Boolean(guest.bach_invited)} over Notion ${notionBach})`);
    }
    if (Boolean(guest.invite_sent) !== notionStdSent) {
      siteConflicts.push(`invite_sent (kept ${Boolean(guest.invite_sent)} on site; imported STD=${notionStdSent} separately)`);
    }
    if (guest.address && guest.address.trim() && notionAddress && guest.address.trim() !== notionAddress) {
      siteConflicts.push('address (kept existing site address)');
    }
    if (guest.party_group && guest.party_group.trim() && derivedGroup && guest.party_group.trim() !== derivedGroup) {
      siteConflicts.push(`party_group (kept "${guest.party_group}" over "${derivedGroup}")`);
    }

    if (siteConflicts.length > 0) {
      conflictsPreserved.push({
        id: guest.id,
        slug: guest.slug,
        name: guest.name,
        conflicts: siteConflicts
      });
    }

    const weddingActive = Boolean(guest.wedding_invited);
    const nuanceNote = buildGroupNuanceNote(guest, rows);

    const mergedRaw = {
      slug: guest.slug,
      name: guest.name,
      members: Array.isArray(guest.members) ? guest.members : [],
      email: guest.email || '',
      phone: guest.phone || '',
      address: (guest.address && guest.address.trim()) ? guest.address : notionAddress,
      invite_sent: Boolean(guest.invite_sent),
      party_group: (guest.party_group && guest.party_group.trim()) ? guest.party_group : derivedGroup,
      category: (guest.category && guest.category.trim()) ? guest.category : notionCategory,
      family_side: (guest.family_side && guest.family_side.trim()) ? guest.family_side : notionSide,
      save_the_date_sent: Boolean(guest.save_the_date_sent) || notionStdSent,
      save_the_date_method:
        (guest.save_the_date_method && guest.save_the_date_method.trim())
          ? guest.save_the_date_method
          : notionStdMethod,
      wedding_invited: Boolean(guest.wedding_invited),
      wedding_plus_one: Boolean(guest.wedding_plus_one),
      bach_invited: Boolean(guest.bach_invited),
      bach_plus_one: Boolean(guest.bach_plus_one),
      rehearsal_invited: Boolean(guest.rehearsal_invited) || (weddingActive && notionRehearsal),
      farewell_invited: Boolean(guest.farewell_invited) || (weddingActive && notionFarewell),
      slep_invited: Boolean(guest.slep_invited) || notionSlepInvited,
      slep_std_sent: Boolean(guest.slep_std_sent) || notionSlepStdSent,
      slep_rsvp_status:
        (guest.slep_rsvp_status && guest.slep_rsvp_status.trim())
          ? guest.slep_rsvp_status
          : notionSlepStatus,
      slep_likelihood:
        guest.slep_likelihood !== null && guest.slep_likelihood !== undefined
          ? guest.slep_likelihood
          : notionSlepLikelihood,
      notes: appendNoteIfMissing(guest.notes, nuanceNote)
    };

    const normalized = normalizeGuestPayload(mergedRaw);
    updates.push({
      id: guest.id,
      slug: guest.slug,
      matchedNotionNames: rows.map((r) => r.rawName),
      record: normalized
    });
  }

  const creates = unmatchedRows.map((row) => {
    const record = normalizeGuestPayload({
      name: row.rawName,
      slug: slugifyGuestName(row.rawName),
      address: row.address,
      invite_sent: false,
      party_group: derivePartyGroup(row.category, row.family_side),
      category: row.category,
      family_side: row.family_side,
      save_the_date_sent: row.save_the_date_sent,
      save_the_date_method: row.save_the_date_method,
      wedding_invited: true,
      wedding_plus_one: row.plus_one,
      bach_invited: row.bach_invited,
      bach_plus_one: row.bach_invited,
      rehearsal_invited: row.rehearsal_invited,
      farewell_invited: row.farewell_invited,
      slep_invited: row.slep_invited,
      slep_std_sent: row.slep_std_sent,
      slep_rsvp_status: row.slep_rsvp_status,
      slep_likelihood: row.slep_likelihood
    });
    return {
      notionName: row.rawName,
      record
    };
  });

  return {
    totalNotionRows: parsedRows.length,
    updates,
    creates,
    conflictsPreserved
  };
}
