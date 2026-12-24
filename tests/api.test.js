import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import { createGuestsHandlers, GET as defaultGuestsGET } from '../api/guests.js';
import { createRsvpsHandlers, GET as defaultGET } from '../api/rsvps.js';
import { ensureSchema } from '../lib/db.js';
import {
  ALL_STOP_INDICES,
  QUEST_STOPS,
  LAST_STOP,
  buildBachSchedule,
  buildBachScheduleFromStops,
  resolveSelectedStops
} from '../lib/quest-stops.js';
import { INITIAL_GUESTS } from '../lib/seed-guests.js';
import {
  cleanMultilineAddress,
  derivePartyGroup,
  parseNotionCsv,
  planNotionGuestImport
} from '../lib/notion-import.js';
import {
  ValidationError,
  formatPartyDisplayName,
  normalizeGuestPayload,
  normalizeRsvpPayload,
  slugifyGuestName
} from '../lib/validation.js';

function createInMemorySql(initialRows = [], initialGuests = []) {
  let nextId = initialRows.reduce((max, r) => Math.max(max, r.id), 0) + 1;
  let nextGuestId = initialGuests.reduce((max, g) => Math.max(max, g.id), 0) + 1;
  const rows = initialRows.map((r) => ({
    attending_members: null,
    declined_members: null,
    ...r
  }));
  const guestRows = initialGuests.map((g) => ({
    members: [],
    address: '',
    invite_sent: false,
    category: '',
    family_side: '',
    save_the_date_sent: false,
    save_the_date_method: '',
    rehearsal_invited: false,
    farewell_invited: false,
    slep_invited: false,
    slep_std_sent: false,
    slep_rsvp_status: '',
    slep_likelihood: null,
    ...g
  }));
  const meta = new Map();

  function sql(strings, ...values) {
    const query = strings.join('?').replace(/\s+/g, ' ').trim();

    if (
      query.startsWith('CREATE TABLE IF NOT EXISTS rsvps') ||
      query.startsWith('ALTER TABLE rsvps') ||
      query.startsWith('CREATE TABLE IF NOT EXISTS guests') ||
      query.startsWith('ALTER TABLE guests') ||
      query.startsWith('CREATE TABLE IF NOT EXISTS app_meta')
    ) {
      return Promise.resolve([]);
    }

    if (query.startsWith("SELECT value FROM app_meta WHERE key = 'guests_seeded_v1'")) {
      const val = meta.get('guests_seeded_v1');
      return Promise.resolve(val !== undefined ? [{ value: val }] : []);
    }

    if (query.startsWith('SELECT COUNT(*)::int AS count FROM guests')) {
      return Promise.resolve([{ count: guestRows.length }]);
    }

    if (query.includes('FROM jsonb_to_recordset(?::jsonb)')) {
      const records = JSON.parse(values[0]);
      const now = new Date().toISOString();
      for (const rec of records) {
        if (!guestRows.some((g) => g.slug === rec.slug)) {
          guestRows.push({
            id: nextGuestId++,
            slug: rec.slug,
            name: rec.name,
            members: [],
            email: '',
            phone: '',
            address: '',
            invite_sent: false,
            party_group: '',
            category: '',
            family_side: '',
            save_the_date_sent: false,
            save_the_date_method: '',
            wedding_invited: Boolean(rec.wedding_invited),
            wedding_plus_one: Boolean(rec.wedding_plus_one),
            bach_invited: Boolean(rec.bach_invited),
            bach_plus_one: Boolean(rec.bach_plus_one),
            rehearsal_invited: false,
            farewell_invited: false,
            slep_invited: false,
            slep_std_sent: false,
            slep_rsvp_status: '',
            slep_likelihood: null,
            notes: '',
            created_at: now,
            updated_at: now
          });
        }
      }
      return Promise.resolve([]);
    }

    if (query.startsWith('INSERT INTO app_meta')) {
      if (!meta.has('guests_seeded_v1')) {
        meta.set('guests_seeded_v1', 'true');
      }
      return Promise.resolve([]);
    }

    if (query.startsWith('SELECT') && query.includes('FROM rsvps')) {
      let result = [...rows];
      if (query.includes('WHERE event = ?')) {
        const event = values[0];
        result = result.filter((r) => r.event === event);
      }
      result.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at) || b.id - a.id);
      return Promise.resolve(result.map((r) => ({ ...r })));
    }

    if (query.startsWith('INSERT INTO rsvps')) {
      const [
        event,
        guest_slug,
        name,
        email,
        attending,
        plus_one,
        plus_one_name,
        solo_ack,
        attending_members,
        declined_members,
        arrive_idx,
        depart_idx,
        selected_stops,
        arrive_at,
        depart_after,
        schedule,
        notes,
        source
      ] = values;

      const now = new Date().toISOString();
      const existing = rows.find((r) => r.event === event && r.guest_slug === guest_slug);
      if (existing) {
        Object.assign(existing, {
          name,
          email,
          attending,
          plus_one,
          plus_one_name,
          solo_ack,
          attending_members,
          declined_members,
          arrive_idx,
          depart_idx,
          selected_stops,
          arrive_at,
          depart_after,
          schedule,
          notes,
          source,
          updated_at: now
        });
        return Promise.resolve([{ ...existing }]);
      }

      const created = {
        id: nextId++,
        event,
        guest_slug,
        name,
        email,
        attending,
        plus_one,
        plus_one_name,
        solo_ack,
        attending_members,
        declined_members,
        arrive_idx,
        depart_idx,
        selected_stops,
        arrive_at,
        depart_after,
        schedule,
        notes,
        source,
        submitted_at: now,
        updated_at: now
      };
      rows.push(created);
      return Promise.resolve([{ ...created }]);
    }

    if (query.startsWith('UPDATE rsvps r SET guest_slug = ?')) {
      const [newSlug, oldSlug, checkSlug] = values;
      const now = new Date().toISOString();
      for (const r of rows) {
        if (r.guest_slug === oldSlug) {
          const collision = rows.some((r2) => r2.event === r.event && r2.guest_slug === checkSlug);
          if (!collision) {
            r.guest_slug = newSlug;
            r.updated_at = now;
          }
        }
      }
      return Promise.resolve([]);
    }

    if (query.startsWith('UPDATE rsvps')) {
      const [
        event,
        guest_slug,
        name,
        email,
        attending,
        plus_one,
        plus_one_name,
        solo_ack,
        attending_members,
        declined_members,
        arrive_idx,
        depart_idx,
        selected_stops,
        arrive_at,
        depart_after,
        schedule,
        notes,
        source,
        id
      ] = values;

      const target = rows.find((r) => r.id === id);
      if (!target) return Promise.resolve([]);

      const duplicate = rows.find((r) => r.id !== id && r.event === event && r.guest_slug === guest_slug);
      if (duplicate) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        return Promise.reject(err);
      }

      Object.assign(target, {
        event,
        guest_slug,
        name,
        email,
        attending,
        plus_one,
        plus_one_name,
        solo_ack,
        attending_members,
        declined_members,
        arrive_idx,
        depart_idx,
        selected_stops,
        arrive_at,
        depart_after,
        schedule,
        notes,
        source,
        updated_at: new Date().toISOString()
      });
      return Promise.resolve([{ ...target }]);
    }

    if (query.startsWith('DELETE FROM rsvps')) {
      if (query.includes('WHERE guest_slug = ?')) {
        const guest_slug = values[0];
        const removed = [];
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (rows[i].guest_slug === guest_slug) {
            const [item] = rows.splice(i, 1);
            removed.push({ id: item.id });
          }
        }
        return Promise.resolve(removed.reverse());
      }

      let idx = -1;
      if (query.includes('WHERE id = ?')) {
        const id = values[0];
        idx = rows.findIndex((r) => r.id === id);
      } else if (query.includes('WHERE event = ? AND guest_slug = ?')) {
        const [event, guest_slug] = values;
        idx = rows.findIndex((r) => r.event === event && r.guest_slug === guest_slug);
      }
      if (idx === -1) return Promise.resolve([]);
      const [removed] = rows.splice(idx, 1);
      return Promise.resolve([{ id: removed.id }]);
    }

    if (query.startsWith('SELECT') && query.includes('FROM guests')) {
      let result = [...guestRows];
      if (query.includes('WHERE id = ?')) {
        result = result.filter((g) => g.id === values[0]);
      } else if (query.includes('WHERE slug = ? AND wedding_invited = TRUE')) {
        result = result.filter((g) => g.slug === values[0] && g.wedding_invited);
      } else if (query.includes('WHERE slug = ? AND bach_invited = TRUE')) {
        result = result.filter((g) => g.slug === values[0] && g.bach_invited);
      } else if (query.includes('WHERE slug = ?')) {
        result = result.filter((g) => g.slug === values[0]);
      } else if (query.includes('WHERE wedding_invited = TRUE')) {
        result = result.filter((g) => g.wedding_invited);
      } else if (query.includes('WHERE bach_invited = TRUE')) {
        result = result.filter((g) => g.bach_invited);
      }
      result.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id - b.id);
      return Promise.resolve(result.map((g) => ({ ...g })));
    }

    if (query.startsWith('INSERT INTO guests')) {
      const [
        slug,
        name,
        members,
        email,
        phone,
        address,
        invite_sent,
        party_group,
        category,
        family_side,
        save_the_date_sent,
        save_the_date_method,
        wedding_invited,
        wedding_plus_one,
        bach_invited,
        bach_plus_one,
        rehearsal_invited,
        farewell_invited,
        slep_invited,
        slep_std_sent,
        slep_rsvp_status,
        slep_likelihood,
        notes
      ] = values;

      if (guestRows.some((g) => g.slug === slug)) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        return Promise.reject(err);
      }

      const now = new Date().toISOString();
      const created = {
        id: nextGuestId++,
        slug,
        name,
        members: Array.isArray(members) ? [...members] : [],
        email,
        phone,
        address,
        invite_sent: Boolean(invite_sent),
        party_group,
        category,
        family_side,
        save_the_date_sent: Boolean(save_the_date_sent),
        save_the_date_method,
        wedding_invited,
        wedding_plus_one,
        bach_invited,
        bach_plus_one,
        rehearsal_invited: Boolean(rehearsal_invited),
        farewell_invited: Boolean(farewell_invited),
        slep_invited: Boolean(slep_invited),
        slep_std_sent: Boolean(slep_std_sent),
        slep_rsvp_status,
        slep_likelihood,
        notes,
        created_at: now,
        updated_at: now
      };
      guestRows.push(created);
      return Promise.resolve([{ ...created }]);
    }

    if (query.startsWith('UPDATE guests')) {
      const [
        slug,
        name,
        members,
        email,
        phone,
        address,
        invite_sent,
        party_group,
        category,
        family_side,
        save_the_date_sent,
        save_the_date_method,
        wedding_invited,
        wedding_plus_one,
        bach_invited,
        bach_plus_one,
        rehearsal_invited,
        farewell_invited,
        slep_invited,
        slep_std_sent,
        slep_rsvp_status,
        slep_likelihood,
        notes,
        id
      ] = values;

      const target = guestRows.find((g) => g.id === id);
      if (!target) return Promise.resolve([]);

      if (guestRows.some((g) => g.id !== id && g.slug === slug)) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        return Promise.reject(err);
      }

      Object.assign(target, {
        slug,
        name,
        members: Array.isArray(members) ? [...members] : [],
        email,
        phone,
        address,
        invite_sent: Boolean(invite_sent),
        party_group,
        category,
        family_side,
        save_the_date_sent: Boolean(save_the_date_sent),
        save_the_date_method,
        wedding_invited,
        wedding_plus_one,
        bach_invited,
        bach_plus_one,
        rehearsal_invited: Boolean(rehearsal_invited),
        farewell_invited: Boolean(farewell_invited),
        slep_invited: Boolean(slep_invited),
        slep_std_sent: Boolean(slep_std_sent),
        slep_rsvp_status,
        slep_likelihood,
        notes,
        updated_at: new Date().toISOString()
      });
      return Promise.resolve([{ ...target }]);
    }

    if (query.startsWith('DELETE FROM guests')) {
      let idx = -1;
      if (query.includes('WHERE id = ?')) {
        idx = guestRows.findIndex((g) => g.id === values[0]);
      } else if (query.includes('WHERE slug = ?')) {
        idx = guestRows.findIndex((g) => g.slug === values[0]);
      }
      if (idx === -1) return Promise.resolve([]);
      const [removed] = guestRows.splice(idx, 1);
      return Promise.resolve([{ id: removed.id, slug: removed.slug, name: removed.name }]);
    }

    return Promise.reject(new Error(`Unsupported test SQL query: ${query}`));
  }

  return sql;
}

test('quest-stops exports 7 stops and builds schedules accurately', () => {
  assert.equal(QUEST_STOPS.length, 7);
  assert.equal(LAST_STOP, 6);
  assert.equal(buildBachSchedule(0, 6).schedule, 'Full Weekend');
  assert.deepEqual(buildBachSchedule(2, 5), {
    arriveIdx: 2,
    departIdx: 5,
    arriveAt: 'Fri 6 PM · Tournament of Kings',
    departAfter: 'Sat Night · Club Crawl',
    schedule: 'Fri 6 PM · Tournament of Kings to Sat Night · Club Crawl'
  });
});

test('quest-stops builds à la carte schedules and resolves legacy records', () => {
  assert.deepEqual(ALL_STOP_INDICES, [0, 1, 2, 3, 4, 5, 6]);

  assert.deepEqual(buildBachScheduleFromStops(ALL_STOP_INDICES), {
    selectedStops: [0, 1, 2, 3, 4, 5, 6],
    arriveIdx: 0,
    departIdx: 6,
    arriveAt: 'Fri 2 PM · Arrival & Crowns',
    departAfter: 'Sun AM · Café & Farewells',
    schedule: 'Full Weekend'
  });

  assert.deepEqual(buildBachScheduleFromStops([5, 0, 2, 2]), {
    selectedStops: [0, 2, 5],
    arriveIdx: 0,
    departIdx: 5,
    arriveAt: 'Fri 2 PM · Arrival & Crowns',
    departAfter: 'Sat Night · Club Crawl',
    schedule: 'Arrival & Crowns, Tournament of Kings, Club Crawl'
  });

  assert.deepEqual(buildBachScheduleFromStops([3]), {
    selectedStops: [3],
    arriveIdx: 3,
    departIdx: 3,
    arriveAt: 'Sat Day · D&D One-Shot',
    departAfter: 'Sat Day · D&D One-Shot',
    schedule: 'D&D One-Shot'
  });

  assert.deepEqual(resolveSelectedStops({ attending: 'yes', selected_stops: [5, 1, 3, 1] }), [1, 3, 5]);
  assert.deepEqual(resolveSelectedStops({ attending: 'yes', selected_stops: null, arrive_idx: 2, depart_idx: 4 }), [2, 3, 4]);
  assert.deepEqual(resolveSelectedStops({ attending: 'yes', selected_stops: null }), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(resolveSelectedStops({ attending: 'no', selected_stops: [0, 1] }), []);
});

test('slugifyGuestName handles apostrophes, diacritics, and spacing', () => {
  assert.equal(slugifyGuestName("A'Mari Metoyer"), 'amari-metoyer');
  assert.equal(slugifyGuestName('  José Álvarez  '), 'jose-alvarez');
});

test('normalizeRsvpPayload validates wedding +1, soloAck, and declined cleanup', () => {
  const plusOne = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'Tori-Watson',
    name: 'Tori Watson',
    email: 'tori@example.com',
    attending: 'yes',
    plusOne: 'yes',
    plusOneName: 'Marcus Reed',
    soloAck: true,
    notes: 'Vegetarian for Marcus'
  });
  assert.equal(plusOne.guest_slug, 'tori-watson');
  assert.equal(plusOne.plus_one, true);
  assert.equal(plusOne.plus_one_name, 'Marcus Reed');
  assert.equal(plusOne.solo_ack, false);

  const solo = normalizeRsvpPayload({
    guest: 'olivia-el-bard',
    name: 'Olivia El Bard',
    email: 'olivia@example.com',
    attending: 'yes',
    plusOne: 'no',
    soloAck: true
  });
  assert.equal(solo.event, 'wedding');
  assert.equal(solo.plus_one, false);
  assert.equal(solo.solo_ack, true);

  const declined = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'joel-ruud',
    name: 'Joel Ruud',
    email: 'joel@example.com',
    attending: 'no',
    plusOne: 'yes',
    plusOneName: 'Guest',
    soloAck: true
  });
  assert.equal(declined.plus_one, false);
  assert.equal(declined.plus_one_name, '');
  assert.equal(declined.solo_ack, false);
});

test('normalizeRsvpPayload validates bach à la carte events, legacy ranges, and defaults', () => {
  const full = normalizeRsvpPayload({
    event: 'bach',
    guest: 'tug',
    name: 'Tug',
    email: 'tug@example.com',
    attending: 'yes'
  });
  assert.deepEqual(full.selected_stops, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(full.arrive_idx, 0);
  assert.equal(full.depart_idx, 6);
  assert.equal(full.schedule, 'Full Weekend');

  const alaCarte = normalizeRsvpPayload({
    event: 'bach',
    guest: 'patrick-egbert',
    name: 'Patrick Egbert',
    email: 'patrick@example.com',
    attending: 'yes',
    selectedStops: [6, 0, 4, 2, 4]
  });
  assert.deepEqual(alaCarte.selected_stops, [0, 2, 4, 6]);
  assert.equal(alaCarte.arrive_idx, 0);
  assert.equal(alaCarte.depart_idx, 6);
  assert.equal(alaCarte.schedule, 'Arrival & Crowns, Tournament of Kings, Group Dinner, Café & Farewells');

  const partial = normalizeRsvpPayload({
    event: 'bach',
    guest: 'victoria-yu',
    name: 'Victoria Yu',
    email: 'victoria@example.com',
    attending: 'yes',
    arriveIdx: 2,
    departIdx: 5
  });
  assert.deepEqual(partial.selected_stops, [2, 3, 4, 5]);
  assert.equal(partial.arrive_idx, 2);
  assert.equal(partial.depart_idx, 5);
  assert.equal(partial.arrive_at, 'Fri 6 PM · Tournament of Kings');
  assert.equal(partial.depart_after, 'Sat Night · Club Crawl');

  for (const badStops of [[], [7], [-1], 'all', [true], ['']]) {
    assert.throws(
      () =>
        normalizeRsvpPayload({
          event: 'bach',
          guest: 'victoria-yu',
          name: 'Victoria Yu',
          email: 'victoria@example.com',
          attending: 'yes',
          selectedStops: badStops
        }),
      ValidationError
    );
  }

  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'bach',
        guest: 'victoria-yu',
        name: 'Victoria Yu',
        email: 'victoria@example.com',
        attending: 'yes',
        arriveIdx: 5,
        departIdx: 2
      }),
    ValidationError
  );

  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'bach',
        guest: 'victoria-yu',
        name: 'Victoria Yu',
        email: 'victoria@example.com',
        attending: 'yes',
        arriveIdx: 0,
        departIdx: 7
      }),
    ValidationError
  );

  const declinedBach = normalizeRsvpPayload({
    event: 'bach',
    guest: 'jeremy',
    name: 'Jeremy',
    email: 'jeremy@example.com',
    attending: 'no',
    selectedStops: [0, 2, 5],
    arriveIdx: 1,
    departIdx: 4
  });
  assert.equal(declinedBach.selected_stops, null);
  assert.equal(declinedBach.arrive_idx, null);
  assert.equal(declinedBach.depart_idx, null);
  assert.equal(declinedBach.schedule, '');

  const weddingRsvp = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'tori-watson',
    name: 'Tori Watson',
    email: 'tori@example.com',
    attending: 'yes',
    selectedStops: [0, 1]
  });
  assert.equal(weddingRsvp.selected_stops, null);
});

test('normalizeRsvpPayload allows optional email and auto-slug for admin source', () => {
  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        guest: 'grandma-randel',
        name: 'Grandma Randel',
        email: '',
        attending: 'yes',
        source: 'form'
      }),
    ValidationError
  );

  const adminRecord = normalizeRsvpPayload({
    event: 'wedding',
    name: 'Uncle Bob',
    email: '',
    attending: 'yes',
    source: 'admin'
  });
  assert.equal(adminRecord.guest_slug, 'uncle-bob');
  assert.equal(adminRecord.email, '');
  assert.equal(adminRecord.source, 'admin');

  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        name: 'Uncle Bob',
        email: 'not-an-email',
        attending: 'yes',
        source: 'admin'
      }),
    ValidationError
  );
});

test('API handlers support full CRUD, upsert deduplication, conflict 409, and filtering', async () => {
  const sql = createInMemorySql();
  const { GET, POST, PUT, DELETE } = createRsvpsHandlers({
    getSql: () => sql,
    ensureSchema: async () => {}
  });

  // 1. Empty GET
  const emptyRes = await GET(new Request('http://localhost/api/rsvps'));
  assert.equal(emptyRes.status, 200);
  const emptyData = await emptyRes.json();
  assert.equal(emptyData.ok, true);
  assert.deepEqual(emptyData.rsvps, []);

  // 2. POST Wedding RSVP
  const postWedding = await POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'wedding',
        guest: 'tori-watson',
        name: 'Tori Watson',
        email: 'tori@example.com',
        attending: 'yes',
        plusOne: 'yes',
        plusOneName: 'Marcus',
        notes: 'Veg'
      })
    })
  );
  assert.equal(postWedding.status, 200);
  const weddingCreated = (await postWedding.json()).rsvp;
  assert.equal(weddingCreated.id, 1);

  // 3. Duplicate POST upserts in place
  const postUpsert = await POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'wedding',
        guest: 'tori-watson',
        name: 'Tori Watson',
        email: 'tori@example.com',
        attending: 'yes',
        plusOne: 'yes',
        plusOneName: 'Marcus Reed',
        notes: 'Vegan'
      })
    })
  );
  const upserted = (await postUpsert.json()).rsvp;
  assert.equal(upserted.id, 1);
  assert.equal(upserted.plus_one_name, 'Marcus Reed');

  // 4. POST Bach RSVP with non-contiguous à la carte events
  const postBach = await POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'bach',
        guest: 'victoria-yu',
        name: 'Victoria Yu',
        email: 'victoria@example.com',
        attending: 'yes',
        selectedStops: [0, 2, 4, 6]
      })
    })
  );
  assert.equal(postBach.status, 200);
  const bachCreated = (await postBach.json()).rsvp;
  assert.equal(bachCreated.id, 2);
  assert.deepEqual(bachCreated.selected_stops, [0, 2, 4, 6]);

  // 5. Filtered GET
  const bachListRes = await GET(new Request('http://localhost/api/rsvps?event=bach'));
  const bachList = (await bachListRes.json()).rsvps;
  assert.equal(bachList.length, 1);
  assert.equal(bachList[0].guest_slug, 'victoria-yu');
  assert.deepEqual(bachList[0].selected_stops, [0, 2, 4, 6]);

  // 6. Invalid event query
  const badEventRes = await GET(new Request('http://localhost/api/rsvps?event=rehearsal'));
  assert.equal(badEventRes.status, 400);

  // 7. PUT update with non-contiguous selectedStops
  const putRes = await PUT(
    new Request('http://localhost/api/rsvps', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 2,
        event: 'bach',
        guest: 'victoria-yu',
        name: 'Victoria Yu',
        email: 'victoria@example.com',
        attending: 'yes',
        selectedStops: [1, 3, 5],
        notes: 'Updated events!'
      })
    })
  );
  assert.equal(putRes.status, 200);
  const updated = (await putRes.json()).rsvp;
  assert.deepEqual(updated.selected_stops, [1, 3, 5]);
  assert.equal(updated.arrive_idx, 1);
  assert.equal(updated.depart_idx, 5);
  assert.equal(updated.notes, 'Updated events!');

  // 8. PUT 409 conflict when colliding with existing (event, guest_slug)
  const conflictRes = await PUT(
    new Request('http://localhost/api/rsvps', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 2,
        event: 'wedding',
        guest: 'tori-watson',
        name: 'Tori Watson',
        attending: 'yes'
      })
    })
  );
  assert.equal(conflictRes.status, 409);

  // 9. PUT 404 missing
  const missingPut = await PUT(
    new Request('http://localhost/api/rsvps', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 999,
        event: 'wedding',
        guest: 'nobody',
        name: 'Nobody',
        attending: 'no'
      })
    })
  );
  assert.equal(missingPut.status, 404);

  // 10. DELETE by query id + 404 on second delete
  const delRes = await DELETE(new Request('http://localhost/api/rsvps?id=1', { method: 'DELETE' }));
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deletedId, 1);

  const delMissing = await DELETE(new Request('http://localhost/api/rsvps?id=1', { method: 'DELETE' }));
  assert.equal(delMissing.status, 404);
});

test('Default GET returns 503 DB_NOT_CONFIGURED when DATABASE_URL is missing', async () => {
  const prevDbUrl = process.env.DATABASE_URL;
  const prevPgUrl = process.env.POSTGRES_URL;
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;

  try {
    const res = await defaultGET(new Request('http://localhost/api/rsvps'));
    assert.equal(res.status, 503);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.equal(data.code, 'DB_NOT_CONFIGURED');
  } finally {
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    if (prevPgUrl !== undefined) process.env.POSTGRES_URL = prevPgUrl;
  }
});

test('INITIAL_GUESTS defines 42 unique valid wedding and 17 bach seed records', () => {
  assert.equal(INITIAL_GUESTS.length, 42);

  const seenSlugs = new Set();
  for (const guest of INITIAL_GUESTS) {
    assert.equal(seenSlugs.has(guest.slug), false, `Duplicate seed slug: ${guest.slug}`);
    seenSlugs.add(guest.slug);

    const normalized = normalizeGuestPayload(guest);
    assert.equal(normalized.slug, guest.slug);
    assert.equal(normalized.name, guest.name);
    assert.equal(normalized.wedding_invited, true);
    assert.equal(normalized.wedding_plus_one, guest.wedding_plus_one);
    assert.equal(normalized.bach_invited, guest.bach_invited);
    assert.equal(normalized.bach_plus_one, guest.bach_plus_one);
  }

  const bachGuests = INITIAL_GUESTS.filter((g) => g.bach_invited);
  assert.equal(bachGuests.length, 17);
  assert.equal(bachGuests.every((g) => g.bach_plus_one === true), true);
});

test('static guest JSON files are removed and frontend pages use DB-only lookups', async () => {
  await assert.rejects(
    () => fs.access(new URL('../public/guests.json', import.meta.url)),
    { code: 'ENOENT' }
  );
  await assert.rejects(
    () => fs.access(new URL('../public/bach-guests.json', import.meta.url)),
    { code: 'ENOENT' }
  );

  const htmlFiles = ['../public/rsvp.html', '../public/rsvp-mxmtoon.html', '../public/bach.html', '../public/admin.html'];
  for (const relPath of htmlFiles) {
    const html = await fs.readFile(new URL(relPath, import.meta.url), 'utf8');
    assert.equal(html.includes('guests.json'), false, `${relPath} should not reference guests.json`);
    assert.equal(html.includes('bach-guests.json'), false, `${relPath} should not reference bach-guests.json`);
  }
});

test('vercel.json configures rewrites and noindex headers for /admin, /mxmtoon, /rsvp/:guest, and /bach/:guest', async () => {
  const raw = await fs.readFile(new URL('../vercel.json', import.meta.url), 'utf8');
  const config = JSON.parse(raw);

  assert.deepEqual(config.rewrites, [
    { source: '/admin', destination: '/admin.html' },
    { source: '/mxmtoon', destination: '/rsvp-mxmtoon.html' },
    { source: '/rsvp/mxmtoon', destination: '/rsvp-mxmtoon.html' },
    { source: '/rsvp', destination: '/rsvp.html' },
    { source: '/rsvp/:guest', destination: '/rsvp.html' },
    { source: '/bach', destination: '/bach.html' },
    { source: '/bach/:guest', destination: '/bach.html' }
  ]);

  const noindexSources = config.headers
    .filter((rule) => rule.headers.some((h) => h.key === 'X-Robots-Tag' && h.value === 'noindex, nofollow'))
    .map((rule) => rule.source);
  assert.equal(noindexSources.includes('/mxmtoon'), true);
  assert.equal(noindexSources.includes('/rsvp/mxmtoon'), true);
  assert.equal(noindexSources.includes('/rsvp-mxmtoon.html'), true);
});

test('normalizeGuestPayload validates slugs, emails, defaults, address, invite_sent, and +1 coupling', () => {
  const minimal = normalizeGuestPayload({ name: "A'Mari Metoyer" });
  assert.equal(minimal.slug, 'amari-metoyer');
  assert.equal(minimal.address, '');
  assert.equal(minimal.invite_sent, false);
  assert.equal(minimal.wedding_invited, true);
  assert.equal(minimal.wedding_plus_one, false);
  assert.equal(minimal.bach_invited, false);
  assert.equal(minimal.bach_plus_one, false);

  const clearedPlusOnes = normalizeGuestPayload({
    name: 'Test Guest',
    slug: 'test_guest-1',
    email: 'test@example.com',
    phone: '555-0100',
    address: '  123 Royal Way\nLas Vegas, NV 89101  ',
    inviteSent: true,
    partyGroup: 'Friends',
    weddingInvited: false,
    weddingPlusOne: true,
    bachInvited: false,
    bachPlusOne: true,
    notes: 'VIP'
  });
  assert.equal(clearedPlusOnes.address, '123 Royal Way\nLas Vegas, NV 89101');
  assert.equal(clearedPlusOnes.invite_sent, true);
  assert.equal(clearedPlusOnes.wedding_invited, false);
  assert.equal(clearedPlusOnes.wedding_plus_one, false);
  assert.equal(clearedPlusOnes.bach_invited, false);
  assert.equal(clearedPlusOnes.bach_plus_one, false);
  assert.equal(clearedPlusOnes.party_group, 'Friends');

  const longAddress = normalizeGuestPayload({
    name: 'Long Address Guest',
    address: 'A'.repeat(600),
    invite_sent: 'no'
  });
  assert.equal(longAddress.address.length, 500);
  assert.equal(longAddress.invite_sent, false);

  const bachDefaultPlusOne = normalizeGuestPayload({
    name: 'Bach Pal',
    wedding_invited: false,
    bach_invited: true
  });
  assert.equal(bachDefaultPlusOne.bach_invited, true);
  assert.equal(bachDefaultPlusOne.bach_plus_one, true);

  assert.throws(
    () => normalizeGuestPayload({ name: 'Bad Slug', slug: 'bad slug!' }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Bad Email', email: 'invalid-email' }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Bad Flag', wedding_invited: 'maybe' }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Bad Sent Flag', invite_sent: 'pending' }),
    ValidationError
  );
});

test('ensureSchema seeds 42 guests once and does not re-seed after deletion', async () => {
  const sql = createInMemorySql();
  await ensureSchema(sql);

  const afterFirst = await sql`SELECT * FROM guests`;
  assert.equal(afterFirst.length, 42);

  // Delete all guests and call ensureSchema with a fresh sql wrapper sharing the same underlying store?
  // Note: schemaPromises caches per sql function reference, so test both deleting all guests and bypassing cache:
  for (const row of afterFirst) {
    await sql`DELETE FROM guests WHERE id = ${row.id}`;
  }
  assert.equal((await sql`SELECT * FROM guests`).length, 0);

  // Simulate a new serverless cold start against the same database (new sql function sharing meta/guestRows is tested via flag):
  const metaRows = await sql`SELECT value FROM app_meta WHERE key = 'guests_seeded_v1'`;
  assert.deepEqual(metaRows, [{ value: 'true' }]);
});

test('ensureSchema skips re-seeding on a new cold-start client once guests_seeded_v1 is recorded', async () => {
  const backingSql = createInMemorySql();
  const coldStart1 = (strings, ...values) => backingSql(strings, ...values);
  const coldStart2 = (strings, ...values) => backingSql(strings, ...values);

  await ensureSchema(coldStart1);
  const seeded = await backingSql`SELECT * FROM guests`;
  assert.equal(seeded.length, 42);

  for (const g of seeded) {
    await backingSql`DELETE FROM guests WHERE id = ${g.id}`;
  }
  assert.equal((await backingSql`SELECT * FROM guests`).length, 0);

  await ensureSchema(coldStart2);
  assert.equal((await backingSql`SELECT * FROM guests`).length, 0);
});

test('Guests API supports full CRUD, event filtering, public privacy, PATCH defaults, slug cascade, and delete options', async () => {
  const sql = createInMemorySql(
    [
      {
        id: 1,
        event: 'wedding',
        guest_slug: 'alice-smith',
        name: 'Alice Smith',
        email: 'alice@example.com',
        attending: 'yes',
        plus_one: false,
        plus_one_name: '',
        solo_ack: true,
        arrive_idx: null,
        depart_idx: null,
        selected_stops: null,
        arrive_at: '',
        depart_after: '',
        schedule: '',
        notes: 'Vegan',
        source: 'form',
        submitted_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 2,
        event: 'wedding',
        guest_slug: 'alice-new',
        name: 'Colliding Record',
        email: 'collide@example.com',
        attending: 'no',
        plus_one: false,
        plus_one_name: '',
        solo_ack: false,
        arrive_idx: null,
        depart_idx: null,
        selected_stops: null,
        arrive_at: '',
        depart_after: '',
        schedule: '',
        notes: '',
        source: 'admin',
        submitted_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 3,
        event: 'bach',
        guest_slug: 'alice-smith',
        name: 'Alice Smith',
        email: 'alice@example.com',
        attending: 'yes',
        plus_one: false,
        plus_one_name: '',
        solo_ack: false,
        arrive_idx: 0,
        depart_idx: 6,
        selected_stops: [0, 1, 2, 3, 4, 5, 6],
        arrive_at: 'Fri 2 PM · Arrival & Crowns',
        depart_after: 'Sun AM · Café & Farewells',
        schedule: 'Full Weekend',
        notes: '',
        source: 'form',
        submitted_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      }
    ],
    [
      {
        id: 10,
        slug: 'tori-watson',
        name: 'Tori Watson',
        email: 'tori-private@example.com',
        phone: '555-9999',
        address: '412 Silverwood Ave\nLas Vegas, NV 89101',
        invite_sent: true,
        party_group: 'College',
        wedding_invited: true,
        wedding_plus_one: true,
        bach_invited: true,
        bach_plus_one: true,
        notes: 'Private admin note',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 11,
        slug: 'olivia-el-bard',
        name: 'Olivia El Bard',
        email: 'olivia@example.com',
        phone: '',
        address: '',
        invite_sent: false,
        party_group: 'Family',
        wedding_invited: true,
        wedding_plus_one: false,
        bach_invited: false,
        bach_plus_one: false,
        notes: '',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      }
    ]
  );

  const { GET, POST, PUT, PATCH, DELETE } = createGuestsHandlers({
    getSql: () => sql,
    ensureSchema: async () => {}
  });
  const rsvpHandlers = createRsvpsHandlers({
    getSql: () => sql,
    ensureSchema: async () => {}
  });

  // 1. List all and event-filtered guests
  const allRes = await GET(new Request('http://localhost/api/guests'));
  assert.equal(allRes.status, 200);
  assert.equal((await allRes.json()).guests.length, 2);

  const bachOnly = await GET(new Request('http://localhost/api/guests?event=bach'));
  assert.equal(bachOnly.status, 200);
  const bachList = (await bachOnly.json()).guests;
  assert.equal(bachList.length, 1);
  assert.equal(bachList[0].slug, 'tori-watson');

  const badEvent = await GET(new Request('http://localhost/api/guests?event=dinner'));
  assert.equal(badEvent.status, 400);

  // 2. Public invite lookup returns minimal payload and enforces event eligibility
  const publicLookup = await GET(new Request('http://localhost/api/guests?event=wedding&guest=tori-watson'));
  assert.equal(publicLookup.status, 200);
  const publicData = await publicLookup.json();
  assert.deepEqual(publicData.guest, { slug: 'tori-watson', name: 'Tori Watson', plusOne: true, members: [] });
  assert.equal(publicData.guest.email, undefined);
  assert.equal(publicData.guest.phone, undefined);
  assert.equal(publicData.guest.address, undefined);
  assert.equal(publicData.guest.invite_sent, undefined);
  assert.equal(publicData.guest.notes, undefined);
  assert.equal(publicData.guest.party_group, undefined);

  const uninvitedLookup = await GET(new Request('http://localhost/api/guests?event=bach&guest=olivia-el-bard'));
  assert.equal(uninvitedLookup.status, 404);

  // 3. POST creates guest (201) and rejects duplicate slug (409)
  const createRes = await POST(
    new Request('http://localhost/api/guests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Smith',
        email: 'alice@example.com',
        phone: '555-1234',
        address: '100 Maple St\nAustin, TX 78701',
        party_group: 'Friends',
        wedding_invited: true,
        wedding_plus_one: false,
        bach_invited: false,
        notes: 'Prefers vegetarian'
      })
    })
  );
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()).guest;
  assert.equal(created.slug, 'alice-smith');
  assert.equal(created.address, '100 Maple St\nAustin, TX 78701');
  assert.equal(created.invite_sent, false);
  assert.equal(created.party_group, 'Friends');

  const dupRes = await POST(
    new Request('http://localhost/api/guests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Another Alice', slug: 'alice-smith' })
    })
  );
  assert.equal(dupRes.status, 409);

  // 4. PATCH toggles bach_invited -> auto-enables bach_plus_one, and toggles invite_sent while preserving address
  const patchRes = await PATCH(
    new Request('http://localhost/api/guests', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: created.id, bach_invited: true, invite_sent: true })
    })
  );
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).guest;
  assert.equal(patched.bach_invited, true);
  assert.equal(patched.bach_plus_one, true);
  assert.equal(patched.invite_sent, true);
  assert.equal(patched.address, '100 Maple St\nAustin, TX 78701');

  // 5. PUT updates guest + cascades slug rename safely (updates non-colliding bach RSVP, preserves colliding wedding RSVP)
  const putRes = await PUT(
    new Request('http://localhost/api/guests', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: created.id,
        slug: 'alice-new',
        name: 'Alice New',
        email: 'alice.new@example.com',
        phone: '555-5678',
        address: '200 Oak Ave, Apt 4B\nLas Vegas, NV 89109',
        invite_sent: false,
        party_group: 'VIP',
        wedding_invited: true,
        wedding_plus_one: true,
        bach_invited: true,
        bach_plus_one: false,
        notes: 'Updated setup'
      })
    })
  );
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.equal(putData.slugChanged, true);
  assert.equal(putData.guest.slug, 'alice-new');
  assert.equal(putData.guest.address, '200 Oak Ave, Apt 4B\nLas Vegas, NV 89109');
  assert.equal(putData.guest.invite_sent, false);
  assert.equal(putData.guest.bach_plus_one, false);

  const rsvpsAfterRename = (await (await rsvpHandlers.GET(new Request('http://localhost/api/rsvps'))).json()).rsvps;
  assert.equal(rsvpsAfterRename.find((r) => r.id === 3).guest_slug, 'alice-new');
  assert.equal(rsvpsAfterRename.find((r) => r.id === 1).guest_slug, 'alice-smith');

  const putMissing = await PUT(
    new Request('http://localhost/api/guests', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 9999, name: 'Nobody', slug: 'nobody' })
    })
  );
  assert.equal(putMissing.status, 404);

  const putConflict = await PUT(
    new Request('http://localhost/api/guests', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: created.id, name: 'Tori', slug: 'tori-watson' })
    })
  );
  assert.equal(putConflict.status, 409);

  // 6. DELETE with deleteRsvps=false preserves RSVPs, deleteRsvps=true removes matching RSVPs
  const delPreserveRes = await DELETE(new Request('http://localhost/api/guests?id=11&deleteRsvps=false', { method: 'DELETE' }));
  assert.equal(delPreserveRes.status, 200);
  assert.deepEqual((await delPreserveRes.json()).deletedRsvpIds, []);

  const delCascadeRes = await DELETE(
    new Request(`http://localhost/api/guests?id=${created.id}&deleteRsvps=true`, { method: 'DELETE' })
  );
  assert.equal(delCascadeRes.status, 200);
  const delCascadeData = await delCascadeRes.json();
  assert.deepEqual(delCascadeData.deletedRsvpIds.sort((a, b) => a - b), [2, 3]);

  const delMissing = await DELETE(new Request(`http://localhost/api/guests?id=${created.id}`, { method: 'DELETE' }));
  assert.equal(delMissing.status, 404);
});

test('Default Guests GET returns 503 DB_NOT_CONFIGURED when DATABASE_URL is missing', async () => {
  const prevDbUrl = process.env.DATABASE_URL;
  const prevPgUrl = process.env.POSTGRES_URL;
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;

  try {
    const res = await defaultGuestsGET(new Request('http://localhost/api/guests'));
    assert.equal(res.status, 503);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.equal(data.code, 'DB_NOT_CONFIGURED');
  } finally {
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    if (prevPgUrl !== undefined) process.env.POSTGRES_URL = prevPgUrl;
  }
});

test('formatPartyDisplayName formats couples and groups with shared or distinct surnames', () => {
  assert.equal(formatPartyDisplayName(['Jeff Giammalva', 'Lisa Giammalva']), 'Jeff & Lisa Giammalva');
  assert.equal(formatPartyDisplayName(['Olivia El Bard', 'Sam El Bard']), 'Olivia & Sam El Bard');
  assert.equal(
    formatPartyDisplayName(['Jeff Giammalva', 'Lisa Giammalva', 'Jessica Giammalva']),
    'Jeff, Lisa & Jessica Giammalva'
  );
  assert.equal(formatPartyDisplayName(['Alice Smith', 'Bob Jones']), 'Alice Smith & Bob Jones');
  assert.equal(formatPartyDisplayName(['Jeremy', 'Naty']), 'Jeremy & Naty');
  assert.equal(formatPartyDisplayName(['A', 'B', 'C']), 'A, B & C');
});

test('normalizeGuestPayload validates couple/group members, auto-name, and errors', () => {
  const couple = normalizeGuestPayload({
    members: ['  Jeff Giammalva ', 'Lisa Giammalva', '']
  });
  assert.equal(couple.name, 'Jeff & Lisa Giammalva');
  assert.equal(couple.slug, 'jeff-lisa-giammalva');
  assert.deepEqual(couple.members, ['Jeff Giammalva', 'Lisa Giammalva']);

  const customGroup = normalizeGuestPayload({
    name: 'The Dahlke Family',
    slug: 'dahlke-family',
    members: ['Hristo Dahlke', 'Jason Dahlke', 'Gwenyth Dahlke', 'Charity Dahlke']
  });
  assert.equal(customGroup.name, 'The Dahlke Family');
  assert.equal(customGroup.slug, 'dahlke-family');
  assert.equal(customGroup.members.length, 4);

  assert.throws(
    () => normalizeGuestPayload({ name: 'Solo', members: ['Only One'] }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Dupes', members: ['Alice', 'alice'] }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Not Array', members: 'Alice & Bob' }),
    ValidationError
  );
  assert.throws(
    () => normalizeGuestPayload({ name: 'Too Big', members: Array.from({ length: 21 }, (_, i) => `Guest ${i + 1}`) }),
    ValidationError
  );
});

test('normalizeRsvpPayload supports all couple/group attendance combinations (both, one, other, neither)', () => {
  const bothComing = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'jeff-lisa-giammalva',
    name: 'Jeff & Lisa Giammalva',
    email: 'jeff@example.com',
    attendingMembers: ['Jeff Giammalva', 'Lisa Giammalva'],
    declinedMembers: []
  });
  assert.equal(bothComing.attending, 'yes');
  assert.deepEqual(bothComing.attending_members, ['Jeff Giammalva', 'Lisa Giammalva']);
  assert.deepEqual(bothComing.declined_members, []);

  const firstOnly = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'jeff-lisa-giammalva',
    name: 'Jeff & Lisa Giammalva',
    email: 'jeff@example.com',
    attending: 'yes',
    attendingMembers: ['Jeff Giammalva'],
    declinedMembers: ['Lisa Giammalva'],
    soloAck: true
  });
  assert.equal(firstOnly.attending, 'yes');
  assert.deepEqual(firstOnly.attending_members, ['Jeff Giammalva']);
  assert.deepEqual(firstOnly.declined_members, ['Lisa Giammalva']);
  assert.equal(firstOnly.solo_ack, true);

  const secondOnly = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'jeff-lisa-giammalva',
    name: 'Jeff & Lisa Giammalva',
    email: 'lisa@example.com',
    attending: 'yes',
    attendingMembers: ['Lisa Giammalva'],
    declinedMembers: ['Jeff Giammalva']
  });
  assert.equal(secondOnly.attending, 'yes');
  assert.deepEqual(secondOnly.attending_members, ['Lisa Giammalva']);
  assert.deepEqual(secondOnly.declined_members, ['Jeff Giammalva']);

  const neitherComing = normalizeRsvpPayload({
    event: 'wedding',
    guest: 'jeff-lisa-giammalva',
    name: 'Jeff & Lisa Giammalva',
    email: 'jeff@example.com',
    attendingMembers: [],
    declinedMembers: ['Jeff Giammalva', 'Lisa Giammalva'],
    plusOne: 'yes',
    plusOneName: 'Ignored',
    soloAck: true
  });
  assert.equal(neitherComing.attending, 'no');
  assert.deepEqual(neitherComing.attending_members, []);
  assert.deepEqual(neitherComing.declined_members, ['Jeff Giammalva', 'Lisa Giammalva']);
  assert.equal(neitherComing.plus_one, false);
  assert.equal(neitherComing.plus_one_name, '');
  assert.equal(neitherComing.solo_ack, false);

  // Contradictory attending flag or overlapping names must fail
  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        guest: 'jeff-lisa-giammalva',
        name: 'Jeff & Lisa Giammalva',
        email: 'jeff@example.com',
        attending: 'yes',
        attendingMembers: [],
        declinedMembers: ['Jeff Giammalva', 'Lisa Giammalva']
      }),
    ValidationError
  );
  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        guest: 'jeff-lisa-giammalva',
        name: 'Jeff & Lisa Giammalva',
        email: 'jeff@example.com',
        attending: 'no',
        attendingMembers: ['Jeff Giammalva'],
        declinedMembers: ['Lisa Giammalva']
      }),
    ValidationError
  );
  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        guest: 'jeff-lisa-giammalva',
        name: 'Jeff & Lisa Giammalva',
        email: 'jeff@example.com',
        attendingMembers: ['Jeff Giammalva'],
        declinedMembers: ['jeff giammalva']
      }),
    ValidationError
  );
  assert.throws(
    () =>
      normalizeRsvpPayload({
        event: 'wedding',
        guest: 'jeff-lisa-giammalva',
        name: 'Jeff & Lisa Giammalva',
        email: 'jeff@example.com',
        attendingMembers: [],
        declinedMembers: []
      }),
    ValidationError
  );
});

test('Guests and RSVPs APIs support end-to-end couple/group invite creation, lookup, and RSVP updates', async () => {
  const sql = createInMemorySql();
  const guestsApi = createGuestsHandlers({ getSql: () => sql, ensureSchema: async () => {} });
  const rsvpsApi = createRsvpsHandlers({ getSql: () => sql, ensureSchema: async () => {} });

  // 1. Create a couple invite with one shared slug
  const createRes = await guestsApi.POST(
    new Request('http://localhost/api/guests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        members: ['Jeremy', 'Naty'],
        email: 'jeremy@example.com',
        party_group: 'Friends',
        wedding_invited: true,
        wedding_plus_one: false,
        bach_invited: true,
        bach_plus_one: false
      })
    })
  );
  assert.equal(createRes.status, 201);
  const couple = (await createRes.json()).guest;
  assert.equal(couple.name, 'Jeremy & Naty');
  assert.equal(couple.slug, 'jeremy-naty');
  assert.deepEqual(couple.members, ['Jeremy', 'Naty']);

  // 2. Public invite lookup exposes members while hiding private fields
  const lookupRes = await guestsApi.GET(new Request('http://localhost/api/guests?event=wedding&guest=jeremy-naty'));
  assert.equal(lookupRes.status, 200);
  const lookupData = await lookupRes.json();
  assert.deepEqual(lookupData.guest, {
    slug: 'jeremy-naty',
    name: 'Jeremy & Naty',
    plusOne: false,
    members: ['Jeremy', 'Naty']
  });
  assert.equal(lookupData.guest.email, undefined);

  // 3. PATCH preserves members when updating other fields
  const patchRes = await guestsApi.PATCH(
    new Request('http://localhost/api/guests', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: couple.id, notes: 'Close friends' })
    })
  );
  assert.equal(patchRes.status, 200);
  assert.deepEqual((await patchRes.json()).guest.members, ['Jeremy', 'Naty']);

  // 4. Couple submits wedding RSVP with only Jeremy coming
  const rsvpOneRes = await rsvpsApi.POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'wedding',
        guest: 'jeremy-naty',
        name: 'Jeremy & Naty',
        email: 'jeremy@example.com',
        attending: 'yes',
        attendingMembers: ['Jeremy'],
        declinedMembers: ['Naty'],
        soloAck: true,
        notes: 'Naty is working'
      })
    })
  );
  assert.equal(rsvpOneRes.status, 200);
  const rsvpOne = (await rsvpOneRes.json()).rsvp;
  assert.equal(rsvpOne.attending, 'yes');
  assert.deepEqual(rsvpOne.attending_members, ['Jeremy']);
  assert.deepEqual(rsvpOne.declined_members, ['Naty']);

  // 5. Couple updates wedding RSVP to neither coming (upsert in place)
  const rsvpNeitherRes = await rsvpsApi.POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'wedding',
        guest: 'jeremy-naty',
        name: 'Jeremy & Naty',
        email: 'jeremy@example.com',
        attending: 'no',
        attendingMembers: [],
        declinedMembers: ['Jeremy', 'Naty']
      })
    })
  );
  assert.equal(rsvpNeitherRes.status, 200);
  const rsvpNeither = (await rsvpNeitherRes.json()).rsvp;
  assert.equal(rsvpNeither.id, rsvpOne.id);
  assert.equal(rsvpNeither.attending, 'no');
  assert.deepEqual(rsvpNeither.attending_members, []);
  assert.deepEqual(rsvpNeither.declined_members, ['Jeremy', 'Naty']);

  // 6. Couple submits Bach Weekend RSVP with both coming for specific events
  const bachRes = await rsvpsApi.POST(
    new Request('http://localhost/api/rsvps', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'bach',
        guest: 'jeremy-naty',
        name: 'Jeremy & Naty',
        email: 'jeremy@example.com',
        attending: 'yes',
        attendingMembers: ['Jeremy', 'Naty'],
        declinedMembers: [],
        selectedStops: [2, 3, 4]
      })
    })
  );
  assert.equal(bachRes.status, 200);
  const bachRsvp = (await bachRes.json()).rsvp;
  assert.deepEqual(bachRsvp.attending_members, ['Jeremy', 'Naty']);
  assert.deepEqual(bachRsvp.selected_stops, [2, 3, 4]);
});

test('Converting a single guest into a couple and deleting the separate partner guest works cleanly', async () => {
  const sql = createInMemorySql([], [
    {
      id: 1,
      slug: 'jeff-giammalva',
      name: 'Jeff Giammalva',
      members: [],
      email: 'jeff@example.com',
      phone: '',
      address: '',
      invite_sent: false,
      party_group: 'Family',
      wedding_invited: true,
      wedding_plus_one: false,
      bach_invited: false,
      bach_plus_one: false,
      notes: '',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z'
    },
    {
      id: 2,
      slug: 'lisa-giammalva',
      name: 'Lisa Giammalva',
      members: [],
      email: 'lisa@example.com',
      phone: '',
      address: '',
      invite_sent: false,
      party_group: 'Family',
      wedding_invited: true,
      wedding_plus_one: false,
      bach_invited: false,
      bach_plus_one: false,
      notes: '',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z'
    }
  ]);

  const guestsApi = createGuestsHandlers({ getSql: () => sql, ensureSchema: async () => {} });

  // 1. Convert Jeff into Jeff & Lisa couple
  const putRes = await guestsApi.PUT(
    new Request('http://localhost/api/guests', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 1,
        slug: 'jeff-lisa-giammalva',
        name: 'Jeff & Lisa Giammalva',
        members: ['Jeff Giammalva', 'Lisa Giammalva'],
        email: 'jeff@example.com',
        party_group: 'Family',
        wedding_invited: true,
        wedding_plus_one: false,
        bach_invited: false,
        bach_plus_one: false
      })
    })
  );
  assert.equal(putRes.status, 200);
  const updatedCouple = (await putRes.json()).guest;
  assert.equal(updatedCouple.name, 'Jeff & Lisa Giammalva');
  assert.deepEqual(updatedCouple.members, ['Jeff Giammalva', 'Lisa Giammalva']);

  // 2. Delete the now-redundant separate Lisa guest record
  const delRes = await guestsApi.DELETE(
    new Request('http://localhost/api/guests?id=2&deleteRsvps=false', { method: 'DELETE' })
  );
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.deletedId, 2);
  assert.equal(delData.deletedSlug, 'lisa-giammalva');

  // 3. Only the combined couple remains on the guest list
  const listRes = await guestsApi.GET(new Request('http://localhost/api/guests'));
  const remaining = (await listRes.json()).guests;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].slug, 'jeff-lisa-giammalva');
  assert.deepEqual(remaining[0].members, ['Jeff Giammalva', 'Lisa Giammalva']);
});

test('admin.html includes Delete Guest controls across tabs, Edit Invite modal, and couple merge-delete helper', async () => {
  const html = await fs.readFile(new URL('../public/admin.html', import.meta.url), 'utf8');

  // Script parses with zero syntax errors
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'admin.html should contain an inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  // Delete Guest controls exist in the Edit Invite modal and Wedding/Bach row actions
  assert.equal(html.includes('id="guest-modal-delete"'), true);
  assert.equal(html.includes('id="guest-merge-matches"'), true);
  assert.equal(html.includes('id="guest-member-suggestions"'), true);
  assert.equal(html.includes("'Delete Guest'"), true);
  assert.equal(html.includes("'Delete RSVP'"), true);
  assert.equal(html.includes('function findMatchingSeparateGuests('), true);
  assert.equal(html.includes('function renderMergeMatches('), true);
});

test('rsvp-mxmtoon.html has valid script, complete wedding info, fan note, and live API wiring', async () => {
  const html = await fs.readFile(new URL('../public/rsvp-mxmtoon.html', import.meta.url), 'utf8');

  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'rsvp-mxmtoon.html should contain an inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  assert.equal(html.includes('<meta name="robots" content="noindex, nofollow">'), true);
  assert.equal(html.includes("const GUEST_SLUG = 'mxmtoon';"), true);
  assert.equal(html.includes('/api/guests?event=wedding&guest='), true);
  assert.equal(html.includes("fetch('/api/rsvps'"), true);
  assert.equal(html.includes('March 25, 2027'), true);
  assert.equal(html.includes('East Las Vegas Library'), true);
  assert.equal(html.includes('Green Valley Ranch Resort Spa &amp; Casino'), true);
  assert.equal(html.includes('Dress Code &amp; Attire'), true);
  assert.equal(html.includes('huge fans'), true);

  const standardRsvpHtml = await fs.readFile(new URL('../public/rsvp.html', import.meta.url), 'utf8');
  assert.equal(standardRsvpHtml.includes("window.location.replace('/rsvp/mxmtoon')"), true);
});

test('normalizeGuestPayload validates Notion people fields and SLEP likelihood bounds', () => {
  const full = normalizeGuestPayload({
    name: 'Patrick Egbert',
    category: 'Friend',
    familySide: 'Ethan & Holly',
    saveTheDateSent: true,
    saveTheDateMethod: 'Holly, Text',
    rehearsalInvited: false,
    farewellInvited: true,
    slepInvited: true,
    slepStdSent: true,
    slepRsvpStatus: 'Addressed',
    slepLikelihood: 10
  });
  assert.equal(full.category, 'Friend');
  assert.equal(full.family_side, 'Ethan & Holly');
  assert.equal(full.save_the_date_sent, true);
  assert.equal(full.save_the_date_method, 'Holly, Text');
  assert.equal(full.rehearsal_invited, false);
  assert.equal(full.farewell_invited, true);
  assert.equal(full.slep_invited, true);
  assert.equal(full.slep_std_sent, true);
  assert.equal(full.slep_rsvp_status, 'Addressed');
  assert.equal(full.slep_likelihood, 10);

  for (const bad of [0, 11, 4.5, 'high', true]) {
    assert.throws(
      () => normalizeGuestPayload({ name: 'Bad Likelihood', slep_likelihood: bad }),
      ValidationError
    );
  }
});

test('planNotionGuestImport merges Notion CSV while ensuring site data always wins on conflicts', () => {
  assert.equal(
    cleanMultilineAddress('1070 Whitacre Ct.\nLas Vegas, NV. 89123\n '),
    '1070 Whitacre Ct.\nLas Vegas, NV. 89123'
  );
  assert.equal(derivePartyGroup('Family', 'Ethan'), "Ethan's Family");
  assert.equal(derivePartyGroup('Family', 'Holly'), "Holly's Family");
  assert.equal(derivePartyGroup('Friend', 'Ethan, Holly'), 'Mutual Friends');

  const sampleCsv = [
    'Name,Address,Category,Invited To,Likelihood of Coming to SLEP,Plus One?,SLEP RSVP Status,SLEP STD Sent,Save the Date Method of Sending,Sent Save the Date?,Side of Family',
    'Julie El Bard,"7372 Greenbriar Pl, Rancho Cucamonga, CA 91730",Family,,,,,No,Text,Yes,Ethan',
    'Anessa Lambert,"2208 Club Pacific Way\nBldg 9 #205\nLas Vegas NV 89128",Friend,"Bachelor(ette) Party, Farewell Party, Super Late Engagement Party",8,Yes,Addressed,Yes,"Holly, Text",Yes,"Ethan, Holly"',
    'Hristo Dahlke,"2907 Delano Dr.\nHenderson, NV. 89074\n",Family,"Farewell Party, Rehearsal Dinner, Super Late Engagement Party",1,,,No,Text,Yes,Holly',
    'Jason Dahlke,"2907 Delano Dr.\nHenderson, NV. 89074\n",Family,Rehearsal Dinner,,,,No,Text,Yes,Holly',
    'Brand New Pal,"100 Castle Way, Las Vegas, NV 89101",Friend,"Bachelor(ette) Party, Farewell Party",9,Yes,Sent,Yes,Text,Yes,Ethan'
  ].join('\n');

  assert.equal(parseNotionCsv(sampleCsv).length, 5);

  const existingGuests = [
    {
      id: 3,
      slug: 'julie-giammalva',
      name: 'Julie Giammalva',
      members: [],
      email: 'julie@example.com',
      phone: '',
      address: '',
      invite_sent: true,
      party_group: '',
      category: '',
      family_side: '',
      save_the_date_sent: false,
      save_the_date_method: '',
      wedding_invited: true,
      wedding_plus_one: false,
      bach_invited: false,
      bach_plus_one: false,
      rehearsal_invited: false,
      farewell_invited: false,
      slep_invited: false,
      slep_std_sent: false,
      slep_rsvp_status: '',
      slep_likelihood: null,
      notes: 'Mom'
    },
    {
      id: 31,
      slug: 'anessa-lambert',
      name: 'Anessa Lambert',
      members: [],
      email: '',
      phone: '',
      address: '',
      invite_sent: false,
      party_group: '',
      category: '',
      family_side: '',
      save_the_date_sent: false,
      save_the_date_method: '',
      wedding_invited: false,
      wedding_plus_one: false,
      bach_invited: false,
      bach_plus_one: false,
      rehearsal_invited: false,
      farewell_invited: false,
      slep_invited: false,
      slep_std_sent: false,
      slep_rsvp_status: '',
      slep_likelihood: null,
      notes: ''
    },
    {
      id: 19,
      slug: 'dahlkes',
      name: 'Dahlke Family',
      members: ['Charity Dahlke', 'Jason Dahlke', 'Hristo Dahlke', 'Gwyneth Dahlke'],
      email: '',
      phone: '',
      address: '',
      invite_sent: true,
      party_group: '',
      category: '',
      family_side: '',
      save_the_date_sent: false,
      save_the_date_method: '',
      wedding_invited: true,
      wedding_plus_one: false,
      bach_invited: false,
      bach_plus_one: false,
      rehearsal_invited: false,
      farewell_invited: false,
      slep_invited: false,
      slep_std_sent: false,
      slep_rsvp_status: '',
      slep_likelihood: null,
      notes: ''
    }
  ];

  const plan = planNotionGuestImport(sampleCsv, existingGuests);
  assert.equal(plan.updates.length, 3);
  assert.equal(plan.creates.length, 1);

  // 1. Julie: site married name & notes preserved; address/group/STD filled from Notion
  const julie = plan.updates.find((u) => u.slug === 'julie-giammalva').record;
  assert.equal(julie.name, 'Julie Giammalva');
  assert.equal(julie.address, '7372 Greenbriar Pl, Rancho Cucamonga, CA 91730');
  assert.equal(julie.party_group, "Ethan's Family");
  assert.equal(julie.category, 'Family');
  assert.equal(julie.family_side, 'Ethan');
  assert.equal(julie.save_the_date_sent, true);
  assert.equal(julie.save_the_date_method, 'Text');
  assert.equal(julie.notes, 'Mom');

  // 2. Anessa: site uninvited flags win; non-conflicting address/SLEP/metadata imported
  const anessa = plan.updates.find((u) => u.slug === 'anessa-lambert').record;
  assert.equal(anessa.wedding_invited, false);
  assert.equal(anessa.wedding_plus_one, false);
  assert.equal(anessa.bach_invited, false);
  assert.equal(anessa.bach_plus_one, false);
  assert.equal(anessa.invite_sent, false);
  assert.equal(anessa.farewell_invited, false);
  assert.equal(anessa.address, '2208 Club Pacific Way\nBldg 9 #205\nLas Vegas NV 89128');
  assert.equal(anessa.party_group, 'Mutual Friends');
  assert.equal(anessa.slep_invited, true);
  assert.equal(anessa.slep_likelihood, 8);
  assert.equal(anessa.slep_rsvp_status, 'Addressed');

  // 3. Dahlkes: household merged cleanly and per-member event nuance preserved in notes
  const dahlkes = plan.updates.find((u) => u.slug === 'dahlkes').record;
  assert.equal(dahlkes.address, '2907 Delano Dr.\nHenderson, NV. 89074');
  assert.equal(dahlkes.party_group, "Holly's Family");
  assert.equal(dahlkes.rehearsal_invited, true);
  assert.equal(dahlkes.farewell_invited, true);
  assert.equal(dahlkes.slep_invited, true);
  assert.equal(dahlkes.slep_likelihood, 1);
  assert.equal(dahlkes.notes.includes('Hristo Dahlke'), true);

  // 4. Unmatched Notion person queued as a new guest
  assert.equal(plan.creates[0].record.slug, 'brand-new-pal');
  assert.equal(plan.creates[0].record.wedding_plus_one, true);
  assert.equal(plan.creates[0].record.bach_invited, true);
});

test('admin.html includes mobile navigation, mobile sort bars, card layout, and Notion guest fields', async () => {
  const html = await fs.readFile(new URL('../public/admin.html', import.meta.url), 'utf8');

  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'admin.html should contain an inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  assert.equal(html.includes('id="mobile-bottom-nav"'), true);
  assert.equal(html.includes('id="btn-mobile-more"'), true);
  assert.equal(html.includes('id="mobile-more-menu"'), true);
  assert.equal(html.includes('id="wedding-mobile-sort"'), true);
  assert.equal(html.includes('id="bach-mobile-sort"'), true);
  assert.equal(html.includes('id="guests-mobile-sort"'), true);
  assert.equal(html.includes('id="activity-mobile-sort"'), true);
  assert.equal(html.includes('id="guest-modal-category"'), true);
  assert.equal(html.includes('id="guest-modal-side"'), true);
  assert.equal(html.includes('id="guest-modal-std-sent"'), true);
  assert.equal(html.includes('id="guest-modal-rehearsal"'), true);
  assert.equal(html.includes('id="guest-modal-farewell"'), true);
  assert.equal(html.includes('id="guest-modal-slep"'), true);
  assert.equal(html.includes('id="guest-modal-slep-likelihood"'), true);
  assert.equal(html.includes('id="detail-modal"'), true);
  assert.equal(html.includes('id="notes-kpis"'), true);
  assert.equal(html.includes('id="activity-kpis"'), true);
  assert.equal(html.includes('id="btn-bach-mobile-analytics"'), true);
  assert.equal(html.includes('mobile-status-compact'), true);
  assert.equal(html.includes('syncKpiToggleState'), true);
  assert.equal(html.includes('openDetailSheet'), true);
});




