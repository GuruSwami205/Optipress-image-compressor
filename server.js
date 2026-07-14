const express = require('express');
const cors = require('cors');
const multer = require('multer');
const sharp = require('sharp');
const mysql = require('mysql2/promise');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Setup multer memory storage (stores file buffer in RAM)
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB file size limit
});

// MySQL connection config
const dbConfig = {
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT || '3306'),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 5000 // 5 seconds timeout
};

let pool;
let isDbConfigured = false;

if (process.env.DB_HOST && process.env.DB_HOST !== 'localhost') {
  pool = mysql.createPool(dbConfig);
  isDbConfigured = true;
  console.log(`MySQL RDS Configured for host: ${process.env.DB_HOST}`);
} else {
  console.warn('DB_HOST is localhost or empty. Running in Mock Database Mode.');
}

// AWS S3 client setup
const s3Client = new S3Client({
  region: process.env.AWS_REGION || 'eu-north-1'
});
const S3_BUCKET_NAME = process.env.S3_BUCKET_NAME;

// Local Mock History Storage (for testing when DB is not available)
const mockHistory = [];

// Initialize database tables
async function initDb() {
  if (!isDbConfigured) return;
  
  let connection;
  try {
    connection = await pool.getConnection();
    const createTableQuery = `
      CREATE TABLE IF NOT EXISTS compressions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        original_name VARCHAR(255) NOT NULL,
        original_size INT NOT NULL,
        compressed_size INT NOT NULL,
        savings_percent INT NOT NULL,
        s3_key VARCHAR(500) NOT NULL,
        s3_url VARCHAR(1000) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `;
    await connection.query(createTableQuery);
    console.log('Database table "compressions" is ready.');
  } catch (err) {
    console.error('RDS Database initialization failed:', err.message);
    console.warn('Switching to Mock Database Mode due to connection failure.');
    isDbConfigured = false;
  } finally {
    if (connection) connection.release();
  }
}

initDb();

// API Health Check
app.get('/api/health', async (req, res) => {
  let dbStatus = 'MOCK_MODE';
  
  if (isDbConfigured) {
    try {
      const connection = await pool.getConnection();
      await connection.query('SELECT 1');
      dbStatus = 'UP';
      connection.release();
    } catch (err) {
      dbStatus = 'DOWN';
    }
  }
  
  res.json({
    status: dbStatus === 'DOWN' ? 'DEGRADED' : 'OK',
    timestamp: new Date().toISOString(),
    database: {
      status: dbStatus,
      host: process.env.DB_HOST || 'mock-env'
    },
    s3: {
      configured: !!S3_BUCKET_NAME,
      bucketName: S3_BUCKET_NAME || 'mock-bucket'
    }
  });
});

// API endpoint to compress uploaded image
app.post('/api/compress', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded.' });
    }

    const originalName = req.file.originalname;
    const originalSize = req.file.size;
    const quality = Math.min(100, Math.max(10, parseInt(req.body.quality || '80')));

    console.log(`Processing file: ${originalName} (${originalSize} bytes) at quality: ${quality}%`);

    // 1. Process image using Sharp library
    let sharpInstance = sharp(req.file.buffer);
    const metadata = await sharpInstance.metadata();
    
    let compressedBuffer;
    let mimeType = req.file.mimetype;
    let format = metadata.format;

    // Maintain format or default to jpeg compression
    if (format === 'png') {
      compressedBuffer = await sharpInstance.png({ quality: quality, compressionLevel: 8 }).toBuffer();
    } else if (format === 'webp') {
      compressedBuffer = await sharpInstance.webp({ quality: quality }).toBuffer();
    } else if (format === 'gif') {
      compressedBuffer = await sharpInstance.gif().toBuffer(); // GIF support (lossless compress fallback)
    } else {
      // Default to JPEG
      compressedBuffer = await sharpInstance.jpeg({ quality: quality, mozjpeg: true }).toBuffer();
      mimeType = 'image/jpeg';
    }

    const compressedSize = compressedBuffer.length;
    const savingsPercent = Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100));

    console.log(`Compressed size: ${compressedSize} bytes (Savings: ${savingsPercent}%)`);

    // 2. Upload to S3 (or Mock if not configured)
    const s3Key = `compressed/${Date.now()}_${originalName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
    let s3Url = '';

    if (S3_BUCKET_NAME) {
      try {
        const uploadCommand = new PutObjectCommand({
          Bucket: S3_BUCKET_NAME,
          Key: s3Key,
          Body: compressedBuffer,
          ContentType: mimeType
        });
        await s3Client.send(uploadCommand);
        s3Url = `https://${S3_BUCKET_NAME}.s3.${process.env.AWS_REGION || 'eu-north-1'}.amazonaws.com/${s3Key}`;
        console.log(`File uploaded to S3: ${s3Url}`);
      } catch (s3Err) {
        console.error('Failed S3 upload:', s3Err.message);
        return res.status(500).json({ success: false, message: 'Failed to upload compressed image to S3.' });
      }
    } else {
      // Mock S3 URL using inline Base64 data URL for local-only testing
      const base64Image = compressedBuffer.toString('base64');
      s3Url = `data:${mimeType};base64,${base64Image}`;
      console.log('S3 not configured. Generated data URL for testing.');
    }

    // 3. Save details to Database (or local mock array)
    if (isDbConfigured) {
      let connection;
      try {
        connection = await pool.getConnection();
        const insertQuery = `
          INSERT INTO compressions (original_name, original_size, compressed_size, savings_percent, s3_key, s3_url)
          VALUES (?, ?, ?, ?, ?, ?)
        `;
        await connection.query(insertQuery, [originalName, originalSize, compressedSize, savingsPercent, s3Key, s3Url]);
      } catch (dbErr) {
        console.error('Failed to log database metadata:', dbErr.message);
      } finally {
        if (connection) connection.release();
      }
    } else {
      // Mock history log
      mockHistory.unshift({
        id: mockHistory.length + 1,
        original_name: originalName,
        original_size: originalSize,
        compressed_size: compressedSize,
        savings_percent: savingsPercent,
        s3_key: s3Key,
        s3_url: s3Url,
        created_at: new Date().toISOString()
      });
    }

    res.json({
      success: true,
      data: {
        originalName,
        originalSize,
        compressedSize,
        savingsPercent,
        s3Url,
        isMock: !S3_BUCKET_NAME
      }
    });

  } catch (err) {
    console.error('Error during image processing:', err);
    res.status(500).json({ success: false, message: 'Error processing image.', error: err.message });
  }
});

// API endpoint to fetch compression logs/history
app.get('/api/history', async (req, res) => {
  if (isDbConfigured) {
    let connection;
    try {
      connection = await pool.getConnection();
      const [rows] = await connection.query('SELECT * FROM compressions ORDER BY created_at DESC LIMIT 50');
      res.json(rows);
    } catch (err) {
      console.error('Database fetch failed:', err.message);
      res.status(500).json({ success: false, message: 'Could not fetch history.' });
    } finally {
      if (connection) connection.release();
    }
  } else {
    // Return mock history data
    res.json(mockHistory);
  }
});

// Serve public static files for frontend
app.use(express.static('public'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Image Compressor API running on http://0.0.0.0:${PORT}`);
});
