import { datetime, int, json, mysqlTable, tinyint, varchar } from "drizzle-orm/mysql-core"

export const authors = mysqlTable("authors", {
  authorId: int("author_id").autoincrement().primaryKey(),
  displayName: varchar("display_name", { length: 255 }),
  email: varchar("email", { length: 255 }),
  accessLevel: tinyint("access_level"),
  createdAt: datetime("created_at", { mode: "string" }),
})

export const articles = mysqlTable("articles", {
  id: int("id").autoincrement().primaryKey(),
  accessLevel: tinyint("access_level").notNull().default(0),
  isFeatured: tinyint("is_featured").default(0),
  title: varchar("title", { length: 255 }),
  reviewerEmail: varchar("reviewer_email", { length: 255 }),
  token: varchar("token", { length: 255 }),
  authorId: int("author_id"),
  payload: json("payload"),
})
