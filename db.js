/**
 * Justcard Dual-Engine Database Driver (MySQL + JSON Fallback)
 * Auto-creates MySQL tables, auto-migrates existing data, and ensures zero data loss.
 */

const fs = require('fs');
const path = require('path');

let mysql;
try {
  mysql = require('mysql2/promise');
} catch (e) {
  console.warn('mysql2 package not loaded, using JSON engine.');
}

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'justcard9504',
  password: process.env.DB_PASSWORD || process.env.DB_PASS || 'Justcard@9504',
  database: process.env.DB_NAME || 'justcard',
  port: Number(process.env.DB_PORT || 3306),
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 8000
};

let pool = null;
let isMySqlActive = false;

// -------------------------------------------------------------
// JSON File Helpers (Multi-Layer Self-Healing Persistence Engine)
// -------------------------------------------------------------
const MASTER_BACKUP_FILE = path.join(DATA_DIR, 'db.master.json');
const BACKUP_FILE = path.join(DATA_DIR, 'db.backup.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

let cachedJsonDb = null;

function safeReadJson(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      if (raw && raw.trim().length > 0) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    }
  } catch (err) {}
  return null;
}

function readJsonDb() {
  if (cachedJsonDb) return cachedJsonDb;

  let loaded = safeReadJson(DB_FILE);
  if (!loaded || !loaded.users || !Array.isArray(loaded.users)) {
    const master = safeReadJson(MASTER_BACKUP_FILE);
    if (master && master.users && Array.isArray(master.users)) {
      loaded = master;
    } else {
      const backup = safeReadJson(BACKUP_FILE);
      if (backup && backup.users && Array.isArray(backup.users)) {
        loaded = backup;
      }
    }
  }

  if (!loaded || typeof loaded !== 'object') {
    loaded = {};
  }

  cachedJsonDb = {
    adminConfig: Object.assign({
      adminPin: '1234',
      adminName: 'Justcard Admin',
      upiId: '9504329735@okbizaxis',
      upiName: 'JUSTCOMES'
    }, loaded.adminConfig || {}),
    pricing: Object.assign({
      singlePrint: 5,
      a4Document: 2,
      photoMaker: 3,
      resumeMaker: 5,
      pdfEditor: 3
    }, loaded.pricing || {}),
    packages: loaded.packages || {},
    users: Array.isArray(loaded.users) ? loaded.users : [],
    transactions: Array.isArray(loaded.transactions) ? loaded.transactions : [],
    rechargeRequests: Array.isArray(loaded.rechargeRequests) ? loaded.rechargeRequests : []
  };

  return cachedJsonDb;
}

function writeJsonDb(data) {
  try {
    if (!data || typeof data !== 'object') return;

    cachedJsonDb = data;
    const jsonStr = JSON.stringify(data, null, 2);

    const tmpFile = DB_FILE + '.tmp';
    fs.writeFileSync(tmpFile, jsonStr, 'utf-8');
    try {
      fs.renameSync(tmpFile, DB_FILE);
    } catch (e) {
      fs.writeFileSync(DB_FILE, jsonStr, 'utf-8');
    }

    try {
      fs.writeFileSync(MASTER_BACKUP_FILE, jsonStr, 'utf-8');
      fs.writeFileSync(BACKUP_FILE, jsonStr, 'utf-8');
    } catch (b) {}
  } catch (e) {
    console.error('Error writing JSON DB in db.js:', e);
  }
}

// -------------------------------------------------------------
// MySQL Initialization & Auto Table Setup
// -------------------------------------------------------------
async function initDatabase() {
  if (!mysql) {
    console.log('📦 Running with JSON Database engine.');
    return;
  }

  try {
    pool = mysql.createPool(DB_CONFIG);
    const connection = await pool.getConnection();
    console.log(`✅ Connected to MySQL Database "${DB_CONFIG.database}" on ${DB_CONFIG.host}!`);
    isMySqlActive = true;

    // Create Tables
    await connection.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        mobile VARCHAR(20) UNIQUE NOT NULL,
        shopName VARCHAR(255) DEFAULT '',
        pin VARCHAR(32) NOT NULL,
        balance DECIMAL(10,2) DEFAULT 0.00,
        status VARCHAR(20) DEFAULT 'active',
        package_key VARCHAR(50) NULL,
        package_name VARCHAR(100) NULL,
        package_activated_at VARCHAR(64) NULL,
        package_expires_at VARCHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await connection.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id VARCHAR(64) PRIMARY KEY,
        userId VARCHAR(64) NOT NULL,
        mobile VARCHAR(20) NOT NULL,
        shopName VARCHAR(255) DEFAULT '',
        type VARCHAR(20) NOT NULL,
        amount DECIMAL(10,2) DEFAULT 0.00,
        service VARCHAR(255) DEFAULT '',
        balanceAfter DECIMAL(10,2) DEFAULT 0.00,
        timestamp VARCHAR(64) NOT NULL,
        note TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX (userId),
        INDEX (mobile)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await connection.query(`
      CREATE TABLE IF NOT EXISTS recharge_requests (
        id VARCHAR(64) PRIMARY KEY,
        userId VARCHAR(64) NOT NULL,
        mobile VARCHAR(20) NOT NULL,
        shopName VARCHAR(255) DEFAULT '',
        amount DECIMAL(10,2) NOT NULL,
        utr VARCHAR(100) NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        timestamp VARCHAR(64) NOT NULL,
        note TEXT,
        approvedAt VARCHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX (userId),
        INDEX (utr)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await connection.query(`
      CREATE TABLE IF NOT EXISTS system_config (
        key_name VARCHAR(100) PRIMARY KEY,
        config_value LONGTEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Check if initial migration from JSON is needed
    const [rows] = await connection.query('SELECT COUNT(*) as count FROM users');
    if (rows[0].count === 0) {
      console.log('🔄 First run on MySQL: Migrating data from db.json into MySQL tables...');
      const local = readJsonDb();

      // Migrate Users
      if (local.users && local.users.length > 0) {
        for (const u of local.users) {
          await connection.query(`
            INSERT IGNORE INTO users (id, mobile, shopName, pin, balance, status, package_key, package_name, package_activated_at, package_expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            u.id, u.mobile, u.shopName || '', u.pin, Number(u.balance || 0), u.status || 'active',
            u.package ? u.package.key : null,
            u.package ? u.package.name : null,
            u.package ? u.package.activatedAt : null,
            u.package ? u.package.expiresAt : null
          ]);
        }
      }

      // Migrate Transactions
      if (local.transactions && local.transactions.length > 0) {
        for (const t of local.transactions) {
          await connection.query(`
            INSERT IGNORE INTO transactions (id, userId, mobile, shopName, type, amount, service, balanceAfter, timestamp, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            t.id, t.userId, t.mobile, t.shopName || '', t.type, Number(t.amount || 0), t.service || '', Number(t.balanceAfter || 0), t.timestamp || new Date().toISOString(), t.note || ''
          ]);
        }
      }

      // Migrate Configs
      if (local.pricing) {
        await connection.query('INSERT INTO system_config (key_name, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value=?', ['pricing', JSON.stringify(local.pricing), JSON.stringify(local.pricing)]);
      }
      if (local.packages) {
        await connection.query('INSERT INTO system_config (key_name, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value=?', ['packages', JSON.stringify(local.packages), JSON.stringify(local.packages)]);
      }
      if (local.adminConfig) {
        await connection.query('INSERT INTO system_config (key_name, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value=?', ['adminConfig', JSON.stringify(local.adminConfig), JSON.stringify(local.adminConfig)]);
      }

      console.log('🎉 Data migration into MySQL completed successfully!');
    }

    connection.release();
  } catch (err) {
    console.warn(`⚠️ MySQL Connection Warning (${err.message}). Falling back to JSON Database.`);
    isMySqlActive = false;
  }
}

// -------------------------------------------------------------
// Database Operations (Async for MySQL & JSON sync)
// -------------------------------------------------------------

function formatUser(row) {
  if (!row) return null;
  const user = {
    id: row.id,
    mobile: row.mobile,
    shopName: row.shopName,
    pin: row.pin,
    balance: Number(row.balance || 0),
    status: row.status || 'active'
  };
  if (row.package_key) {
    user.package = {
      key: row.package_key,
      name: row.package_name,
      activatedAt: row.package_activated_at,
      expiresAt: row.package_expires_at
    };
  } else {
    user.package = null;
  }
  return user;
}

async function findUser(filter) {
  if (isMySqlActive) {
    try {
      let query = 'SELECT * FROM users WHERE 1=1';
      const params = [];
      if (filter.id) {
        query += ' AND id = ?';
        params.push(filter.id);
      }
      if (filter.mobile) {
        query += ' AND mobile = ?';
        params.push(filter.mobile);
      }
      query += ' LIMIT 1';
      const [rows] = await pool.query(query, params);
      return rows.length > 0 ? formatUser(rows[0]) : null;
    } catch (e) {
      console.error('MySQL findUser error:', e);
    }
  }

  // Fallback
  const local = readJsonDb();
  return local.users.find(u => (filter.id && u.id === filter.id) || (filter.mobile && u.mobile === filter.mobile)) || null;
}

async function getAllUsers() {
  if (isMySqlActive) {
    try {
      const [rows] = await pool.query('SELECT * FROM users ORDER BY created_at DESC');
      return rows.map(formatUser);
    } catch (e) {
      console.error('MySQL getAllUsers error:', e);
    }
  }
  const local = readJsonDb();
  return local.users || [];
}

async function saveUser(user) {
  if (isMySqlActive) {
    try {
      const pkg = user.package || {};
      await pool.query(`
        INSERT INTO users (id, mobile, shopName, pin, balance, status, package_key, package_name, package_activated_at, package_expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          shopName = VALUES(shopName),
          pin = VALUES(pin),
          balance = VALUES(balance),
          status = VALUES(status),
          package_key = VALUES(package_key),
          package_name = VALUES(package_name),
          package_activated_at = VALUES(package_activated_at),
          package_expires_at = VALUES(package_expires_at)
      `, [
        user.id, user.mobile, user.shopName || '', user.pin, Number(user.balance || 0), user.status || 'active',
        pkg.key || null, pkg.name || null, pkg.activatedAt || null, pkg.expiresAt || null
      ]);
      return;
    } catch (e) {
      console.error('MySQL saveUser error:', e);
    }
  }

  // Fallback JSON
  const local = readJsonDb();
  const idx = local.users.findIndex(u => u.id === user.id || u.mobile === user.mobile);
  if (idx >= 0) {
    local.users[idx] = Object.assign({}, local.users[idx], user);
  } else {
    local.users.unshift(user);
  }
  writeJsonDb(local);
}

async function addTransaction(txn) {
  if (isMySqlActive) {
    try {
      await pool.query(`
        INSERT INTO transactions (id, userId, mobile, shopName, type, amount, service, balanceAfter, timestamp, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        txn.id, txn.userId, txn.mobile, txn.shopName || '', txn.type, Number(txn.amount || 0), txn.service || '', Number(txn.balanceAfter || 0), txn.timestamp || new Date().toISOString(), txn.note || ''
      ]);
      return;
    } catch (e) {
      console.error('MySQL addTransaction error:', e);
    }
  }

  // Fallback JSON
  const local = readJsonDb();
  if (!local.transactions) local.transactions = [];
  local.transactions.unshift(txn);
  writeJsonDb(local);
}

async function getTransactions(filter = {}, limit = 50) {
  if (isMySqlActive) {
    try {
      let query = 'SELECT * FROM transactions WHERE 1=1';
      const params = [];
      if (filter.userId) {
        query += ' AND userId = ?';
        params.push(filter.userId);
      }
      if (filter.mobile) {
        query += ' AND mobile = ?';
        params.push(filter.mobile);
      }
      query += ' ORDER BY created_at DESC LIMIT ?';
      params.push(limit);
      const [rows] = await pool.query(query, params);
      return rows;
    } catch (e) {
      console.error('MySQL getTransactions error:', e);
    }
  }

  const local = readJsonDb();
  let list = local.transactions || [];
  if (filter.userId) list = list.filter(t => t.userId === filter.userId);
  if (filter.mobile) list = list.filter(t => t.mobile === filter.mobile);
  return list.slice(0, limit);
}

async function addRechargeRequest(req) {
  if (isMySqlActive) {
    try {
      await pool.query(`
        INSERT INTO recharge_requests (id, userId, mobile, shopName, amount, utr, status, timestamp, note, approvedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        req.id, req.userId, req.mobile, req.shopName || '', Number(req.amount), req.utr, req.status || 'pending', req.timestamp || new Date().toISOString(), req.note || '', req.approvedAt || null
      ]);
      return;
    } catch (e) {
      console.error('MySQL addRechargeRequest error:', e);
    }
  }

  const local = readJsonDb();
  if (!local.rechargeRequests) local.rechargeRequests = [];
  local.rechargeRequests.unshift(req);
  writeJsonDb(local);
}

async function getRechargeRequests(filter = {}, limit = 50) {
  if (isMySqlActive) {
    try {
      let query = 'SELECT * FROM recharge_requests WHERE 1=1';
      const params = [];
      if (filter.id) {
        query += ' AND id = ?';
        params.push(filter.id);
      }
      if (filter.userId) {
        query += ' AND userId = ?';
        params.push(filter.userId);
      }
      if (filter.status) {
        query += ' AND status = ?';
        params.push(filter.status);
      }
      query += ' ORDER BY created_at DESC LIMIT ?';
      params.push(limit);
      const [rows] = await pool.query(query, params);
      return rows;
    } catch (e) {
      console.error('MySQL getRechargeRequests error:', e);
    }
  }

  const local = readJsonDb();
  let list = local.rechargeRequests || [];
  if (filter.id) list = list.filter(r => r.id === filter.id);
  if (filter.userId) list = list.filter(r => r.userId === filter.userId);
  if (filter.status) list = list.filter(r => r.status === filter.status);
  return list.slice(0, limit);
}

async function updateRechargeRequest(id, updates) {
  if (isMySqlActive) {
    try {
      const keys = Object.keys(updates);
      if (keys.length > 0) {
        const setClause = keys.map(k => `${k} = ?`).join(', ');
        const values = keys.map(k => updates[k]);
        values.push(id);
        await pool.query(`UPDATE recharge_requests SET ${setClause} WHERE id = ?`, values);
      }
      return;
    } catch (e) {
      console.error('MySQL updateRechargeRequest error:', e);
    }
  }

  const local = readJsonDb();
  const req = (local.rechargeRequests || []).find(r => r.id === id);
  if (req) {
    Object.assign(req, updates);
    writeJsonDb(local);
  }
}

async function getConfig(key, defaultVal = {}) {
  if (isMySqlActive) {
    try {
      const [rows] = await pool.query('SELECT config_value FROM system_config WHERE key_name = ?', [key]);
      if (rows.length > 0) {
        return JSON.parse(rows[0].config_value);
      }
    } catch (e) {
      console.error('MySQL getConfig error:', e);
    }
  }

  const local = readJsonDb();
  return local[key] !== undefined ? local[key] : defaultVal;
}

async function setConfig(key, value) {
  if (isMySqlActive) {
    try {
      const jsonStr = JSON.stringify(value);
      await pool.query(`
        INSERT INTO system_config (key_name, config_value)
        VALUES (?, ?)
        ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)
      `, [key, jsonStr]);
      return;
    } catch (e) {
      console.error('MySQL setConfig error:', e);
    }
  }

  const local = readJsonDb();
  local[key] = value;
  writeJsonDb(local);
}

async function deleteUser(userId) {
  if (isMySqlActive && userId) {
    try {
      await pool.query('DELETE FROM users WHERE id = ?', [userId]);
    } catch (e) {
      console.error('MySQL deleteUser error:', e);
    }
  }
  const local = readJsonDb();
  const idx = (local.users || []).findIndex(u => u.id === userId);
  if (idx >= 0) {
    local.users.splice(idx, 1);
    writeJsonDb(local);
  }
}

async function loadFullSnapshot() {
  if (!isMySqlActive || !pool) return null;
  try {
    const [userRows] = await pool.query('SELECT * FROM users ORDER BY created_at DESC');
    const [txnRows] = await pool.query('SELECT * FROM transactions ORDER BY created_at DESC LIMIT 5000');
    const [reqRows] = await pool.query('SELECT * FROM recharge_requests ORDER BY created_at DESC LIMIT 2000');
    const [cfgRows] = await pool.query('SELECT key_name, config_value FROM system_config');

    const snapshot = {
      users: userRows.map(formatUser),
      transactions: txnRows.map(t => ({
        id: t.id,
        userId: t.userId,
        mobile: t.mobile,
        shopName: t.shopName || '',
        type: t.type,
        amount: Number(t.amount || 0),
        service: t.service || '',
        balanceAfter: Number(t.balanceAfter || 0),
        timestamp: t.timestamp,
        note: t.note || ''
      })),
      rechargeRequests: reqRows.map(r => ({
        id: r.id,
        userId: r.userId,
        mobile: r.mobile,
        shopName: r.shopName || '',
        amount: Number(r.amount || 0),
        utr: r.utr || '',
        status: r.status || 'pending',
        timestamp: r.timestamp,
        note: r.note || '',
        adminNote: r.note || '',
        approvedAt: r.approvedAt || null
      }))
    };

    for (const row of cfgRows) {
      try {
        snapshot[row.key_name] = JSON.parse(row.config_value);
      } catch (e) {}
    }

    return snapshot;
  } catch (e) {
    console.error('MySQL loadFullSnapshot error:', e.message);
    return null;
  }
}

let syncInProgress = false;
let pendingSyncData = null;

async function syncSnapshot(data) {
  if (!isMySqlActive || !pool || !data || typeof data !== 'object') return false;

  // Coalesce concurrent writes so MySQL never races
  pendingSyncData = JSON.parse(JSON.stringify(data));
  if (syncInProgress) return true;

  syncInProgress = true;
  try {
    while (pendingSyncData) {
      const snap = pendingSyncData;
      pendingSyncData = null;

      if (Array.isArray(snap.users)) {
        for (const u of snap.users) {
          if (!u || !u.id || !u.mobile) continue;
          const pkg = u.package || {};
          await pool.query(`
            INSERT INTO users (id, mobile, shopName, pin, balance, status, package_key, package_name, package_activated_at, package_expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              mobile = VALUES(mobile),
              shopName = VALUES(shopName),
              pin = VALUES(pin),
              balance = VALUES(balance),
              status = VALUES(status),
              package_key = VALUES(package_key),
              package_name = VALUES(package_name),
              package_activated_at = VALUES(package_activated_at),
              package_expires_at = VALUES(package_expires_at)
          `, [
            u.id, u.mobile, u.shopName || '', String(u.pin || ''), Number(u.balance || 0), u.status || 'active',
            pkg.key || null, pkg.name || null, pkg.activatedAt || null, pkg.expiresAt || null
          ]);
        }
      }

      if (Array.isArray(snap.transactions)) {
        for (const t of snap.transactions.slice(0, 500)) {
          if (!t || !t.id || !t.userId) continue;
          await pool.query(`
            INSERT IGNORE INTO transactions (id, userId, mobile, shopName, type, amount, service, balanceAfter, timestamp, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            t.id, t.userId, t.mobile || '', t.shopName || '', t.type || 'debit',
            Number(t.amount || 0), t.service || '', Number(t.balanceAfter || 0),
            t.timestamp || new Date().toISOString(), t.note || ''
          ]);
        }
      }

      if (Array.isArray(snap.rechargeRequests)) {
        for (const r of snap.rechargeRequests.slice(0, 300)) {
          if (!r || !r.id || !r.userId) continue;
          await pool.query(`
            INSERT INTO recharge_requests (id, userId, mobile, shopName, amount, utr, status, timestamp, note, approvedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              status = VALUES(status),
              note = VALUES(note),
              approvedAt = VALUES(approvedAt)
          `, [
            r.id, r.userId, r.mobile || '', r.shopName || '',
            Number(r.amount || 0), r.utr || '', r.status || 'pending',
            r.timestamp || new Date().toISOString(), r.adminNote || r.note || '',
            r.approvedAt || null
          ]);
        }
      }

      for (const key of ['pricing', 'packages', 'adminConfig', 'cashfreeOrders']) {
        if (snap[key] && typeof snap[key] === 'object') {
          const jsonStr = JSON.stringify(snap[key]);
          await pool.query(`
            INSERT INTO system_config (key_name, config_value)
            VALUES (?, ?)
            ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)
          `, [key, jsonStr]);
        }
      }
    }
    return true;
  } catch (e) {
    console.error('MySQL syncSnapshot error:', e.message);
    return false;
  } finally {
    syncInProgress = false;
  }
}

module.exports = {
  initDatabase,
  isMySqlActive: () => isMySqlActive,
  findUser,
  getAllUsers,
  saveUser,
  deleteUser,
  loadFullSnapshot,
  syncSnapshot,
  addTransaction,
  getTransactions,
  addRechargeRequest,
  getRechargeRequests,
  updateRechargeRequest,
  getConfig,
  setConfig,
  readJsonDb,
  writeJsonDb
};
