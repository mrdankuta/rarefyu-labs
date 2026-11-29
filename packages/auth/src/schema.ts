import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Better-Auth tables. Additive-only: never rename columns or drop tables
 * mid-cohort. The DDL lives in ../migrations/*.sql (idempotent, IF NOT EXISTS; apply with src/migrate.ts); this file
 * is the Drizzle mirror better-auth reads, so a column added here needs a migration too. Organization = cohort
 * (owner = instructor, member = learner). Guided-session records carry the claiming user + cohort.
 */
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull().default(""),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  /** "user" | "admin". Set by an operator in SQL; sign-up cannot set it (auth.ts: input false). */
  role: text("role").notNull().default("user"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  activeOrganizationId: text("active_organization_id"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").unique(),
  logo: text("logo"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("member"), // owner = instructor
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").default("member"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  inviterId: text("inviter_id").references(() => user.id),
});

// Guided labs: claiming user + cohort, progress + attempts join here.
export const guidedSession = pgTable("guided_session", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id),
  organizationId: text("organization_id").references(() => organization.id),
  track: text("track").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const attempt = pgTable("attempt", {
  id: text("id").primaryKey(),
  guidedSessionId: text("guided_session_id").references(() => guidedSession.id),
  userId: text("user_id").notNull().references(() => user.id),
  track: text("track").notNull(),
  step: text("step").notNull(),
  pass: integer("pass").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const progress = pgTable("progress", {
  userId: text("user_id").notNull().references(() => user.id),
  track: text("track").notNull(),
  step: text("step").notNull(),
  passedAt: timestamp("passed_at").defaultNow().notNull(),
});
