import { db } from "./db.js";
import { sql } from "drizzle-orm";

// Lightweight bootstrap: creates tables if they don't exist yet. Works the same
// way against the local embedded PGlite database and a real Neon/Postgres
// instance, so there is no separate migration step to run in dev.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
      id varchar(24) PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      pin text,
      connect_code varchar(8) NOT NULL UNIQUE,
      partner_id varchar(24),
      anniversary_date text,
      notifications_enabled boolean NOT NULL DEFAULT true,
      reminder_time text NOT NULL DEFAULT 'random',
      language varchar(2) NOT NULL DEFAULT 'sl',
      created_at timestamp NOT NULL DEFAULT now(),
      pwa_installed_at timestamp,
      source text
    )`,
  `CREATE TABLE IF NOT EXISTS landing_visits (
      id serial PRIMARY KEY,
      source text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS login_codes (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      code_hash text NOT NULL,
      expires_at timestamp NOT NULL,
      used_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS moods (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      level integer NOT NULL,
      note text,
      date text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS questions (
      id serial PRIMARY KEY,
      text text NOT NULL,
      text_en text,
      text_hr text,
      category varchar(32) NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS question_answers (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      question_id integer NOT NULL,
      source varchar(16) NOT NULL DEFAULT 'builtin',
      answer text NOT NULL,
      date text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS challenges (
      id serial PRIMARY KEY,
      text text NOT NULL,
      text_en text,
      text_hr text,
      category varchar(32) NOT NULL,
      difficulty varchar(16) NOT NULL DEFAULT 'easy',
      active boolean NOT NULL DEFAULT true
    )`,
  `CREATE TABLE IF NOT EXISTS challenge_completions (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      challenge_id integer NOT NULL,
      source varchar(16) NOT NULL DEFAULT 'builtin',
      date text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now(),
      completed_at timestamp
    )`,
  `CREATE TABLE IF NOT EXISTS date_ideas (
      id serial PRIMARY KEY,
      title text NOT NULL,
      title_en text,
      title_hr text,
      description text NOT NULL,
      description_en text,
      description_hr text,
      category varchar(24) NOT NULL,
      cost varchar(16) NOT NULL,
      duration varchar(24) NOT NULL,
      location_type varchar(32),
      city text,
      address text,
      phone text,
      website text,
      tags text[],
      lat double precision,
      lng double precision,
      external_id text UNIQUE,
      custom boolean NOT NULL DEFAULT false
    )`,
  `CREATE TABLE IF NOT EXISTS planned_dates (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      idea_id integer NOT NULL,
      scheduled_at timestamp NOT NULL,
      notes text,
      completed boolean NOT NULL DEFAULT false,
      photo text,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      endpoint text NOT NULL UNIQUE,
      p256dh text NOT NULL,
      auth text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS reactions (
      id serial PRIMARY KEY,
      target_type varchar(16) NOT NULL,
      target_id integer NOT NULL,
      user_id varchar(24) NOT NULL,
      emoji varchar(8) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS custom_questions (
      id serial PRIMARY KEY,
      couple_key varchar(49) NOT NULL,
      created_by varchar(24) NOT NULL,
      text text NOT NULL,
      used boolean NOT NULL DEFAULT false,
      used_date text,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS custom_challenges (
      id serial PRIMARY KEY,
      couple_key varchar(49) NOT NULL,
      created_by varchar(24) NOT NULL,
      text text NOT NULL,
      used boolean NOT NULL DEFAULT false,
      used_date text,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS daily_assignments (
      id serial PRIMARY KEY,
      couple_key varchar(49) NOT NULL,
      date text NOT NULL,
      type varchar(16) NOT NULL,
      item_id integer NOT NULL,
      source varchar(16) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS reminder_log (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      date text NOT NULL,
      type text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS milestone_events (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      type varchar(32) NOT NULL,
      value integer NOT NULL,
      created_at timestamp NOT NULL DEFAULT now(),
      dismissed_at timestamp
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS milestone_events_user_type_idx ON milestone_events (user_id, type)`,
  `CREATE TABLE IF NOT EXISTS temptico_clicks (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      source varchar(16) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS feedback (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      category varchar(16) NOT NULL,
      text text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS wishlist_items (
      id serial PRIMARY KEY,
      couple_key varchar(49) NOT NULL,
      created_by varchar(24) NOT NULL,
      text text NOT NULL,
      completed boolean NOT NULL DEFAULT false,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reactions_target_user_idx ON reactions (target_type, target_id, user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS daily_assignment_idx ON daily_assignments (couple_key, date, type)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reminder_log_idx ON reminder_log (user_id, date, type)`,
  // Backfill for databases created before the `source` column existed.
  `ALTER TABLE question_answers ADD COLUMN IF NOT EXISTS source varchar(16) NOT NULL DEFAULT 'builtin'`,
  `ALTER TABLE challenge_completions ADD COLUMN IF NOT EXISTS source varchar(16) NOT NULL DEFAULT 'builtin'`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS external_id text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS date_ideas_external_id_idx ON date_ideas (external_id)`,
  `ALTER TABLE planned_dates ADD COLUMN IF NOT EXISTS photo text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pin text`,
  `ALTER TABLE challenge_completions ADD COLUMN IF NOT EXISTS completed_at timestamp`,
  // Accepting a challenge used to mean completing it. Rows from before this
  // distinction existed were all "completed" the moment they were created —
  // backfill them once, scoped to before this feature shipped so it never
  // touches a genuinely pending acceptance made after.
  `UPDATE challenge_completions SET completed_at = created_at WHERE completed_at IS NULL AND created_at < '2026-08-24'`,
  `ALTER TABLE questions ADD COLUMN IF NOT EXISTS text_en text`,
  `ALTER TABLE questions ADD COLUMN IF NOT EXISTS text_hr text`,
  `ALTER TABLE challenges ADD COLUMN IF NOT EXISTS text_en text`,
  `ALTER TABLE challenges ADD COLUMN IF NOT EXISTS text_hr text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pwa_installed_at timestamp`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS title_en text`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS title_hr text`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS description_en text`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS description_hr text`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS custom boolean NOT NULL DEFAULT false`,
  // reminder_log.type used to be varchar(24); per-planned-date reminder types
  // embed the date's id and can run longer than that.
  `ALTER TABLE reminder_log ALTER COLUMN type TYPE text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS source text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday text`,
  // Emails are stored lowercase now. A row that would collide with another
  // account differing only by case is left alone (it stays reachable through
  // the case-insensitive lookup) rather than failing the migration.
  `UPDATE users SET email = lower(email)
     WHERE email <> lower(email)
       AND NOT EXISTS (SELECT 1 FROM users u2 WHERE lower(u2.email) = lower(users.email) AND u2.id <> users.id)`,
  `CREATE TABLE IF NOT EXISTS game_prompts (
      id serial PRIMARY KEY,
      game_slug varchar(32) NOT NULL,
      text text NOT NULL,
      text_en text,
      text_hr text,
      option_a text,
      option_a_en text,
      option_a_hr text,
      option_b text,
      option_b_en text,
      option_b_hr text
    )`,
  `CREATE TABLE IF NOT EXISTS game_rounds (
      id serial PRIMARY KEY,
      couple_key varchar(49) NOT NULL,
      game_slug varchar(32) NOT NULL,
      prompt_ids text NOT NULL,
      created_by varchar(24) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE TABLE IF NOT EXISTS game_round_answers (
      id serial PRIMARY KEY,
      round_id integer NOT NULL,
      prompt_id integer NOT NULL,
      user_id varchar(24) NOT NULL,
      answer text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS game_round_answers_unique_idx ON game_round_answers (round_id, prompt_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS game_rounds_couple_game_idx ON game_rounds (couple_key, game_slug)`,
  // One mood / answer / challenge acceptance per user per day was only
  // enforced by a check-then-insert in code, which a double tap could slip
  // past. Collapse any duplicates that got in (keeping the earliest row),
  // then enforce it in the database.
  `DELETE FROM moods a USING moods b
     WHERE a.user_id = b.user_id AND a.date = b.date AND a.id > b.id`,
  `DELETE FROM question_answers a USING question_answers b
     WHERE a.user_id = b.user_id AND a.question_id = b.question_id AND a.date = b.date AND a.id > b.id`,
  `DELETE FROM challenge_completions a USING challenge_completions b
     WHERE a.user_id = b.user_id AND a.challenge_id = b.challenge_id AND a.date = b.date AND a.id > b.id`,
  `CREATE UNIQUE INDEX IF NOT EXISTS moods_user_date_idx ON moods (user_id, date)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS question_answers_user_question_date_idx ON question_answers (user_id, question_id, date)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS challenge_completions_user_challenge_date_idx ON challenge_completions (user_id, challenge_id, date)`,
  // Lookups the home screen, scheduler and nearby search run per user.
  `CREATE INDEX IF NOT EXISTS planned_dates_user_scheduled_idx ON planned_dates (user_id, scheduled_at)`,
  `CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id)`,
  `CREATE INDEX IF NOT EXISTS login_codes_user_idx ON login_codes (user_id)`,
  `CREATE INDEX IF NOT EXISTS wishlist_items_couple_idx ON wishlist_items (couple_key)`,
  `CREATE INDEX IF NOT EXISTS custom_questions_couple_idx ON custom_questions (couple_key)`,
  `CREATE INDEX IF NOT EXISTS custom_challenges_couple_idx ON custom_challenges (couple_key)`,
  `CREATE INDEX IF NOT EXISTS reactions_target_idx ON reactions (target_type, target_id)`,
  `CREATE INDEX IF NOT EXISTS date_ideas_lat_lng_idx ON date_ideas (lat, lng)`,
  `CREATE INDEX IF NOT EXISTS users_partner_idx ON users (partner_id)`,
  // Seeded content is matched by a stable key (see seed.ts), so text edits
  // update rows in place instead of inserting duplicates.
  `ALTER TABLE questions ADD COLUMN IF NOT EXISTS seed_key text`,
  `ALTER TABLE questions ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true`,
  `ALTER TABLE challenges ADD COLUMN IF NOT EXISTS seed_key text`,
  `ALTER TABLE date_ideas ADD COLUMN IF NOT EXISTS seed_key text`,
  `ALTER TABLE game_prompts ADD COLUMN IF NOT EXISTS seed_key text`,
  `ALTER TABLE game_prompts ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true`,
  `CREATE UNIQUE INDEX IF NOT EXISTS questions_seed_key_idx ON questions (seed_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS challenges_seed_key_idx ON challenges (seed_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS date_ideas_seed_key_idx ON date_ideas (seed_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS game_prompts_seed_key_idx ON game_prompts (seed_key)`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent boolean NOT NULL DEFAULT false`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_at timestamp`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS advent_tester boolean NOT NULL DEFAULT false`,
  // Advent calendar (see shared/schema.ts).
  `CREATE TABLE IF NOT EXISTS advent_days (
      day integer PRIMARY KEY,
      type varchar(16) NOT NULL,
      title text NOT NULL,
      title_en text,
      title_hr text,
      text text NOT NULL,
      text_en text,
      text_hr text,
      offer_url text,
      offer_url_en text,
      offer_url_hr text,
      updated_at timestamp NOT NULL DEFAULT now()
    )`,
  `ALTER TABLE advent_days ADD COLUMN IF NOT EXISTS gift_code text`,
  `ALTER TABLE advent_days ADD COLUMN IF NOT EXISTS gift_note text`,
  `ALTER TABLE advent_days ADD COLUMN IF NOT EXISTS gift_note_en text`,
  `ALTER TABLE advent_days ADD COLUMN IF NOT EXISTS gift_note_hr text`,
  `CREATE TABLE IF NOT EXISTS advent_participants (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      year integer NOT NULL,
      joined_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS advent_participants_user_year_idx ON advent_participants (user_id, year)`,
  `CREATE TABLE IF NOT EXISTS advent_completions (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      year integer NOT NULL,
      day integer NOT NULL,
      completed_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS advent_completions_user_year_day_idx ON advent_completions (user_id, year, day)`,
  `CREATE TABLE IF NOT EXISTS advent_reward_codes (
      id serial PRIMARY KEY,
      year integer NOT NULL,
      code text NOT NULL UNIQUE,
      user_id varchar(24),
      assigned_at timestamp
    )`,
  `CREATE INDEX IF NOT EXISTS advent_reward_codes_user_idx ON advent_reward_codes (user_id)`,
  `CREATE TABLE IF NOT EXISTS advent_messages (
      id serial PRIMARY KEY,
      user_id varchar(24) NOT NULL,
      year integer NOT NULL,
      day integer NOT NULL,
      text text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS advent_messages_user_year_day_idx ON advent_messages (user_id, year, day)`,
  // Bucket list: who ticked an item off, when, and an optional photo.
  `ALTER TABLE wishlist_items ADD COLUMN IF NOT EXISTS completed_at timestamp`,
  `ALTER TABLE wishlist_items ADD COLUMN IF NOT EXISTS completed_by varchar(24)`,
  `ALTER TABLE wishlist_items ADD COLUMN IF NOT EXISTS photo text`,
  `CREATE TABLE IF NOT EXISTS love_taps (
      id serial PRIMARY KEY,
      from_user_id varchar(24) NOT NULL,
      to_user_id varchar(24) NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE INDEX IF NOT EXISTS love_taps_to_idx ON love_taps (to_user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS love_taps_from_idx ON love_taps (from_user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS love_notes (
      id serial PRIMARY KEY,
      from_user_id varchar(24) NOT NULL,
      to_user_id varchar(24) NOT NULL,
      text text NOT NULL,
      drawn_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    )`,
  `CREATE INDEX IF NOT EXISTS love_notes_to_idx ON love_notes (to_user_id, drawn_at)`,
  // At most one of the app's own welcome notes per person (storage.ts).
  `CREATE UNIQUE INDEX IF NOT EXISTS love_notes_welcome_idx ON love_notes (to_user_id) WHERE from_user_id = 'together'`,
  `CREATE TABLE IF NOT EXISTS couple_quiz_answers (
      user_id varchar(24) PRIMARY KEY,
      answers text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )`,
];

export async function runMigrations() {
  for (const statement of STATEMENTS) {
    await db.execute(sql.raw(statement));
  }
  console.log("[migrate] Tables ensured");
}
