async function ensureCustomersSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_accounts (
      id SERIAL PRIMARY KEY,
      fullname VARCHAR(150) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      passwordhash TEXT NOT NULL,
      createdat TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS pending_customer_signups (
      email VARCHAR(254) PRIMARY KEY,
      fullname VARCHAR(150) NOT NULL,
      passwordhash TEXT NOT NULL,
      codehash TEXT NOT NULL,
      expiresat TIMESTAMP NOT NULL,
      sentat TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      attempts INTEGER NOT NULL DEFAULT 0
    );
  `);
}

module.exports = { ensureCustomersSchema };
