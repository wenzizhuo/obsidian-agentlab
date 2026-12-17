'use strict';
const os = require('node:os');
const fs = require('node:fs');
const MAX_IMAGE = 256 * 1024 * 1024;
const stat = (file) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
const stamp = (item) => (item ? [item.dev, item.ino, item.size, item.mtimeNs, item.ctimeNs].join('/') : '-');
function readRange(file, position, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    let count = 0;
    while (count < length) {
      const n = fs.readSync(fd, buffer, count, length - count, position + count);
      if (!n) break;
      count += n;
    }
    return buffer.subarray(0, count);
  } finally {
    fs.closeSync(fd);
  }
}

function databaseStamp(file) {
  const main = stat(file);
  const wal = stat(file + '-wal');
  const shm = stat(file + '-shm');
  // Persistent rollback journals may be retained with a zeroed header.
  const journal = stat(file + '-journal');
  if (journal && journal.size > 0n && readRange(file + '-journal', 0, 8).some(Boolean))
    throw Error('回滚事务正在写入');
  const index = shm && wal && wal.size > 0n ? readRange(file + '-shm', 0, 96) : null;
  if (index && (index.length !== 96 || !index.subarray(0, 48).equals(index.subarray(48)) || !index[12]))
    throw Error('WAL 索引正在更新');
  const walHead = wal && wal.size >= 32n ? readRange(file + '-wal', 0, 32) : null;
  return {
    main,
    wal,
    index,
    key: [stamp(main), stamp(wal), stamp(journal), index?.toString('hex'), walHead?.toString('hex')].join('|')
  };
}

// SQLite file format §4. Honor the published wal-index end mark. With an orphan
// WAL (no shm), recover only its checksummed prefix ending at a commit frame.
function committedImage(main, wal, index) {
  if (main.length < 100 || main.toString('ascii', 0, 16) !== 'SQLite format 3\0')
    throw Error('数据库头不完整');
  if (!wal.length) return main;
  if (wal.length < 32) throw Error('WAL 头尚未写完');
  const magic = wal.readUInt32BE(0);
  const page = wal.readUInt32BE(8);
  const dbPage = main.readUInt16BE(16) || 0;
  if (
    page < 512 ||
    page > 65536 ||
    (page & (page - 1)) !== 0 ||
    ![0x377f0682, 0x377f0683].includes(magic) ||
    wal.readUInt32BE(4) !== 3007000 ||
    page !== (dbPage === 1 ? 65536 : dbPage)
  )
    throw Error('WAL 格式待确认');
  const nativeWord = os.endianness() === 'LE' ? 'readUInt32LE' : 'readUInt32BE';
  const word = magic === 0x377f0682 ? 'readUInt32LE' : 'readUInt32BE';
  const salt = wal.subarray(16, 24);
  const published = index ? index[nativeWord](16) : null;
  if (published === 0) return main;
  if (index && !index.subarray(32, 40).equals(salt)) throw Error('WAL 正在切换代际');
  let a = 0,
    b = 0;
  function checksum(start, length) {
    for (let i = start; i < start + length; i += 8) {
      a = (a + wal[word](i) + b) >>> 0;
      b = (b + wal[word](i + 4) + a) >>> 0;
    }
  }
  checksum(0, 24);
  if (wal.readUInt32BE(24) !== a || wal.readUInt32BE(28) !== b) throw Error('WAL 头校验失败');
  const stride = page + 24;
  const frames = Math.floor((wal.length - 32) / stride);
  if (published !== null && published > frames) throw Error('WAL 提交尚未完整');
  let committed = 0,
    pages = 0;
  for (let n = 0; n < (published ?? frames); n++) {
    const at = 32 + n * stride;
    if (!wal.subarray(at + 8, at + 16).equals(salt) || !wal.readUInt32BE(at)) break;
    checksum(at, 8);
    checksum(at + 24, page);
    if (a !== wal.readUInt32BE(at + 16) || b !== wal.readUInt32BE(at + 20)) break;
    const size = wal.readUInt32BE(at + 4);
    if (size) {
      committed = n + 1;
      pages = size;
    }
  }
  if (
    index &&
    (committed !== published ||
      pages !== index[nativeWord](20) ||
      a !== index[nativeWord](24) ||
      b !== index[nativeWord](28))
  )
    throw Error('WAL 提交校验待重试');
  if (!committed) return main;
  if (pages * page > MAX_IMAGE) throw Error('数据库超过内存快照上限');
  const out = Buffer.alloc(pages * page);
  main.copy(out);
  for (let n = 0; n < committed; n++) {
    const at = 32 + n * stride;
    const number = wal.readUInt32BE(at);
    if (number <= pages) wal.copy(out, (number - 1) * page, at + 24, at + stride);
  }
  return out;
}

function readSnapshot(file, previous, query) {
  const before = databaseStamp(file);
  if (!before.main) return { key: '', state: 'missing', rows: [] };
  if (previous?.key === before.key) return previous;
  if ([before.main, before.wal].some((s) => s && s.size > BigInt(MAX_IMAGE)))
    throw Error('数据库超过内存快照上限');
  const main = fs.readFileSync(file);
  const wal = before.wal ? fs.readFileSync(file + '-wal') : Buffer.alloc(0);
  if (databaseStamp(file).key !== before.key) throw Error('数据库正在提交');
  const image = committedImage(main, wal, before.index);
  // sqlite3_deserialize requires rollback format. These two bytes belong only to our private image.
  image[18] = image[19] = 1;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.deserialize(image);
    db.exec('PRAGMA query_only=ON');
    return {
      key: before.key, state: 'ok', rows: query(db),
      fileId: before.main.dev + '/' + before.main.ino
    };
  } finally {
    db.close();
  }
}

module.exports = { readRange, readSnapshot, stat, stamp };
