const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');
const sharp = require('sharp');
const parser = require('lambda-multipart-parser');

const s3Client = new S3Client({ region: 'eu-north-1' });
const dynamoClient = new DynamoDBClient({ region: 'eu-north-1' });
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const S3_BUCKET_NAME = 'img-compressor-saver';
const DYNAMODB_TABLE = 'opyt-press-compressor';

exports.handler = async (event) => {
  console.log('Received event:', JSON.stringify(event, null, 2));
  
  try {
    // Parse multipart form-data
    const parsed = await parser.parse(event);
    const file = parsed.files[0];
    const quality = Math.min(100, Math.max(10, parseInt(parsed.quality || '80')));
    
    if (!file) {
      return response(400, { success: false, message: 'No file uploaded.' });
    }

    const originalName = file.filename;
    const originalSize = file.content.length;
    let mimeType = file.contentType;

    console.log(`Processing file: ${originalName} (${originalSize} bytes) at quality: ${quality}%`);

    // Compress using Sharp
    let sharpInstance = sharp(file.content);
    const metadata = await sharpInstance.metadata();
    const format = metadata.format;
    
    let compressedBuffer;
    if (format === 'png') {
      compressedBuffer = await sharpInstance.png({ quality: quality, compressionLevel: 8 }).toBuffer();
    } else if (format === 'webp') {
      compressedBuffer = await sharpInstance.webp({ quality: quality }).toBuffer();
    } else if (format === 'gif') {
      compressedBuffer = await sharpInstance.gif().toBuffer();
    } else {
      // Default to JPEG
      compressedBuffer = await sharpInstance.jpeg({ quality: quality, mozjpeg: true }).toBuffer();
      mimeType = 'image/jpeg';
    }

    const compressedSize = compressedBuffer.length;
    const savingsPercent = Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100));

    // Upload to S3
    const s3Key = `compressed/${Date.now()}_${originalName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
    const s3Url = `https://${S3_BUCKET_NAME}.s3.eu-north-1.amazonaws.com/${s3Key}`;

    await s3Client.send(new PutObjectCommand({
      Bucket: S3_BUCKET_NAME,
      Key: s3Key,
      Body: compressedBuffer,
      ContentType: mimeType,
      ACL: 'public-read' // Make it downloadable since we have ACLs enabled on S3
    }));

    console.log(`Uploaded to S3: ${s3Url}`);

    // Save to DynamoDB
    const record = {
      id: Date.now().toString(),
      original_name: originalName,
      original_size: originalSize,
      compressed_size: compressedSize,
      savings_percent: savingsPercent,
      s3_key: s3Key,
      s3_url: s3Url,
      created_at: new Date().toISOString()
    };

    await docClient.send(new PutCommand({
      TableName: DYNAMODB_TABLE,
      Item: record
    }));

    console.log('Saved metadata to DynamoDB');

    return response(200, {
      success: true,
      data: {
        originalName,
        originalSize,
        compressedSize,
        savingsPercent,
        s3Url
      }
    });

  } catch (error) {
    console.error('Error processing image:', error);
    return response(500, {
      success: false,
      message: 'Error processing image.',
      error: error.message
    });
  }
};

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      'Access-Control-Allow-Methods': 'OPTIONS,POST'
    },
    body: JSON.stringify(body)
  };
}
