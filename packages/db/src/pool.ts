import pg from "pg";

export const makePool = (url = process.env.DATABASE_URL, max = 5): pg.Pool => {
  if (!url) throw new Error("DATABASE_URL is not set");
  return new pg.Pool({ connectionString: url, max });
};
