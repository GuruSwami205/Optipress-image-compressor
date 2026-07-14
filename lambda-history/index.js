const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand } = require('@aws-sdk/lib-dynamodb');

const dynamoClient = new DynamoDBClient({ region: 'eu-north-1' });
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const DYNAMODB_TABLE = 'opyt-press-compressor';

exports.handler = async (event) => {
  try {
    const data = await docClient.send(new ScanCommand({
      TableName: DYNAMODB_TABLE
    }));

    // Sort by created_at desc
    const items = data.Items || [];
    items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    // Limit to 50 items
    const limitedItems = items.slice(0, 50);

    return response(200, limitedItems);
  } catch (error) {
    console.error('Error fetching history:', error);
    return response(500, {
      success: false,
      message: 'Could not fetch history.',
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
      'Access-Control-Allow-Methods': 'OPTIONS,GET'
    },
    body: JSON.stringify(body)
  };
}
