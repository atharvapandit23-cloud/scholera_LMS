const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const path = require('node:path');
const { neon } = require('@neondatabase/serverless');

const app = express();
const sql = neon(process.env.DATABASE_URL || 'postgresql://missing:missing@localhost/missing');
const maxFileSize = 4 * 1024 * 1024;
let schemaPromise;

app.use(express.json({ limit: '100kb' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxFileSize, files: 1 },
});

async function ensureSchema() {
  schemaPromise ||= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS modules (
      id TEXT PRIMARY KEY,
      week INTEGER NOT NULL CHECK (week BETWEEN 1 AND 52),
      title TEXT NOT NULL,
      published BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      size BIGINT NOT NULL,
      mime_type TEXT NOT NULL,
      blob_url TEXT NOT NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS announcements (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      module_id TEXT REFERENCES modules(id) ON DELETE SET NULL,
      module_title TEXT,
      week INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS announcement_files (
      announcement_id TEXT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      PRIMARY KEY (announcement_id, file_id)
    )`;
  })();
  return schemaPromise;
}

app.use(async (_req, res, next) => {
  if (!process.env.DATABASE_URL || !process.env.ADMIN_PASSWORD || (!process.env.BLOB_STORE_ID && !process.env.BLOB_READ_WRITE_TOKEN)) {
    return res.status(503).json({ error: 'Connect a Vercel database and private Blob store, and set the professor password.' });
  }
  try {
    await ensureSchema();
    next();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'The course database could not be initialized.' });
  }
});

function cleanFile(file) {
  return {
    id: file.id,
    name: file.name,
    size: Number(file.size),
    mimeType: file.mime_type,
    uploadedAt: file.uploaded_at,
  };
}

function validText(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

// function requireProfessor(req, res, next) {
//   const expected = Buffer.from(process.env.ADMIN_PASSWORD || '');
//   const provided = Buffer.from(req.get('x-admin-password') || '');
//   if (!expected.length || provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
//     return res.status(401).json({ error: 'Professor password required.' });
//   }
//   next();
// }

app.get('/api/state', async (_req, res, next) => {
  try {
    const [moduleRows, fileRows, announcementRows, announcementFileRows] = await Promise.all([
      sql`SELECT id, week, title, published, created_at FROM modules ORDER BY week, created_at`,
      sql`SELECT id, module_id, name, size, mime_type, uploaded_at FROM files ORDER BY uploaded_at`,
      sql`SELECT id, title, body, module_id, module_title, week, created_at FROM announcements ORDER BY created_at DESC`,
      sql`SELECT announcement_id, file_id FROM announcement_files`,
    ]);
    const filesById = new Map(fileRows.map((file) => [file.id, cleanFile(file)]));
    const filesByModule = new Map();
    for (const file of fileRows) {
      const files = filesByModule.get(file.module_id) || [];
      files.push(cleanFile(file));
      filesByModule.set(file.module_id, files);
    }
    const filesByAnnouncement = new Map();
    for (const link of announcementFileRows) {
      const files = filesByAnnouncement.get(link.announcement_id) || [];
      const file = filesById.get(link.file_id);
      if (file) files.push(file);
      filesByAnnouncement.set(link.announcement_id, files);
    }
    res.json({
      modules: moduleRows.map((module) => ({
        id: module.id,
        week: module.week,
        title: module.title,
        published: module.published,
        createdAt: module.created_at,
        files: filesByModule.get(module.id) || [],
      })),
      announcements: announcementRows.map((announcement) => ({
        id: announcement.id,
        title: announcement.title,
        body: announcement.body,
        moduleId: announcement.module_id,
        moduleTitle: announcement.module_title,
        week: announcement.week,
        createdAt: announcement.created_at,
        files: filesByAnnouncement.get(announcement.id) || [],
      })),
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/modules', requireProfessor, async (req, res, next) => {
  const week = Number(req.body?.week);
  const title = req.body?.title;
  if (!Number.isInteger(week) || week < 1 || week > 52 || !validText(title, 120)) {
    return res.status(400).json({ error: 'Enter a week from 1 to 52 and a title up to 120 characters.' });
  }
  try {
    const id = crypto.randomUUID();
    const [module] = await sql`
      INSERT INTO modules (id, week, title)
      VALUES (${id}, ${week}, ${title.trim()})
      RETURNING id, week, title, published, created_at
    `;
    res.status(201).json({ ...module, createdAt: module.created_at, files: [] });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/modules/:id', requireProfessor, async (req, res, next) => {
  if (typeof req.body?.published !== 'boolean') {
    return res.status(400).json({ error: 'published must be true or false.' });
  }
  try {
    const [module] = await sql`
      UPDATE modules SET published = ${req.body.published}
      WHERE id = ${req.params.id}
      RETURNING id, week, title, published, created_at
    `;
    if (!module) return res.status(404).json({ error: 'Module not found.' });
    const files = await sql`SELECT id, name, size, mime_type, uploaded_at FROM files WHERE module_id = ${module.id}`;
    res.json({ ...module, createdAt: module.created_at, files: files.map(cleanFile) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/modules/:id/files', requireProfessor, async (req, res, next) => {
  upload.single('file')(req, res, async (uploadError) => {
    if (uploadError) {
      const message = uploadError.code === 'LIMIT_FILE_SIZE'
        ? 'Vercel uploads must be 4 MB or smaller.'
        : uploadError.code === 'LIMIT_FILE_COUNT'
          ? 'Upload one file at a time.'
          : uploadError.message;
      return res.status(400).json({ error: message });
    }
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });
    try {
      const [module] = await sql`SELECT id FROM modules WHERE id = ${req.params.id}`;
      if (!module) return res.status(404).json({ error: 'Module not found.' });
      const { put, del } = await import('@vercel/blob');
      const name = req.file.originalname.split(/[\\/]/).pop().slice(0, 255);
      const blob = await put(name, req.file.buffer, {
        access: 'private',
        addRandomSuffix: true,
        contentType: req.file.mimetype || 'application/octet-stream',
      });
      const id = crypto.randomUUID();
      try {
        const [file] = await sql`
          INSERT INTO files (id, module_id, name, size, mime_type, blob_url)
          VALUES (${id}, ${module.id}, ${name}, ${req.file.size}, ${req.file.mimetype || 'application/octet-stream'}, ${blob.url})
          RETURNING id, name, size, mime_type, uploaded_at
        `;
        res.status(201).json(cleanFile(file));
      } catch (error) {
        await del(blob.url).catch(() => {});
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });
});

app.get('/api/files/:id', async (req, res, next) => {
  try {
    const [file] = await sql`
      SELECT f.id, f.name, f.mime_type, f.blob_url, m.published,
        EXISTS (SELECT 1 FROM announcement_files af WHERE af.file_id = f.id) AS announced
      FROM files f JOIN modules m ON m.id = f.module_id
      WHERE f.id = ${req.params.id}
    `;
    if (!file) return res.status(404).json({ error: 'File not found.' });
    if (!file.published && !file.announced) {
      return res.status(403).json({ error: 'This file is not available to students.' });
    }
    const { get } = await import('@vercel/blob');
    const blob = await get(file.blob_url, { access: 'private' });
    if (!blob || blob.statusCode !== 200 || !blob.stream) {
      return res.status(404).json({ error: 'Stored file is missing.' });
    }
    const { Readable } = require('node:stream');
    res.setHeader('Content-Type', blob.blob.contentType || file.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    Readable.fromWeb(blob.stream).pipe(res);
  } catch (error) {
    next(error);
  }
});

app.delete('/api/files/:id', requireProfessor, async (req, res, next) => {
  try {
    const [file] = await sql`DELETE FROM files WHERE id = ${req.params.id} RETURNING blob_url`;
    if (!file) return res.status(404).json({ error: 'File not found.' });
    const { del } = await import('@vercel/blob');
    await del(file.blob_url);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.post('/api/announcements', requireProfessor, async (req, res, next) => {
  const { title, body, moduleId } = req.body || {};
  if (!validText(title, 160) || !validText(body, 5000)) {
    return res.status(400).json({ error: 'Add a title (up to 160 characters) and message (up to 5,000 characters).' });
  }
  try {
    const id = crypto.randomUUID();
    let module = null;
    if (moduleId) {
      [module] = await sql`SELECT id, title, week FROM modules WHERE id = ${moduleId}`;
      if (!module) return res.status(400).json({ error: 'Selected module was not found.' });
    }
    const [announcement] = await sql`
      INSERT INTO announcements (id, title, body, module_id, module_title, week)
      VALUES (${id}, ${title.trim()}, ${body.trim()}, ${module?.id || null}, ${module?.title || null}, ${module?.week || null})
      RETURNING id, title, body, module_id, module_title, week, created_at
    `;
    if (module) {
      await sql`
        INSERT INTO announcement_files (announcement_id, file_id)
        SELECT ${id}, id FROM files WHERE module_id = ${module.id}
        ON CONFLICT DO NOTHING
      `;
    }
    const files = module ? await sql`
      SELECT id, name, size, mime_type, uploaded_at FROM files WHERE module_id = ${module.id}
    ` : [];
    res.status(201).json({
      ...announcement,
      moduleId: announcement.module_id,
      moduleTitle: announcement.module_title,
      createdAt: announcement.created_at,
      files: files.map(cleanFile),
    });
  } catch (error) {
    next(error);
  }
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));
app.use((error, _req, res, _next) => {
  console.error(error);
  if (!res.headersSent) res.status(500).json({ error: 'The server could not save this change.' });
});

module.exports = app;
