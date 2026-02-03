const express = require('express');
const multer = require('multer');
const xml2js = require('xml2js');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const app = express();
const port = 3000;

// Configure multer for file uploads
const upload = multer({ 
  dest: 'uploads/',
  fileFilter: (req, file, cb) => {
    // Only accept .xml files
    if (file.mimetype === 'application/xml' || 
        file.mimetype === 'text/xml' || 
        path.extname(file.originalname).toLowerCase() === '.xml') {
      cb(null, true);
    } else {
      cb(new Error('Only XML files are allowed!'), false);
    }
  }
});

// Create uploads directory if it doesn't exist
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

// Helper function to recursively search for a field in the parsed XML object
function findField(obj, fieldName) {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  
  // Check if current object has the field (case-insensitive)
  for (const key in obj) {
    if (key.toLowerCase() === fieldName.toLowerCase()) {
      // xml2js returns arrays, so get first element if it's an array
      const value = Array.isArray(obj[key]) ? obj[key][0] : obj[key];
      // If it's an object with _ property (text content), return that
      if (value && typeof value === 'object' && value._) {
        return value._;
      }
      return value;
    }
  }
  
  // Recursively search in nested objects
  for (const key in obj) {
    if (typeof obj[key] === 'object') {
      const found = findField(Array.isArray(obj[key]) ? obj[key][0] : obj[key], fieldName);
      if (found !== null) {
        return found;
      }
    }
  }
  
  return null;
}

// Helper function to extract all orders from XML structure
function extractOrders(obj) {
  const orders = [];
  
  if (!obj || typeof obj !== 'object') {
    return orders;
  }
  
  // Check if root level has 'order' or 'orders' key
  const orderKeys = ['order', 'orders', 'orderlist', 'orderList'];
  
  for (const key in obj) {
    const lowerKey = key.toLowerCase();
    
    // If we find an order key
    if (orderKeys.includes(lowerKey)) {
      const value = obj[key];
      
      // If it's an array, add all items
      if (Array.isArray(value)) {
        orders.push(...value);
      } else {
        // Single order object
        orders.push(value);
      }
    }
  }
  
  // If no orders found at root, check if the whole object is an order
  // or recursively search for order structures
  if (orders.length === 0) {
    // Check if object has order-like fields (Order status, Order date/time, etc.)
    if (findField(obj, 'Order status') || findField(obj, 'order status')) {
      orders.push(obj);
    } else {
      // Recursively search for orders
      for (const key in obj) {
        if (typeof obj[key] === 'object') {
          if (Array.isArray(obj[key])) {
            // Process each item in the array
            obj[key].forEach(item => {
              if (typeof item === 'object') {
                const nestedOrders = extractOrders(item);
                if (nestedOrders.length > 0) {
                  orders.push(...nestedOrders);
                }
              }
            });
          } else {
            const nestedOrders = extractOrders(obj[key]);
            if (nestedOrders.length > 0) {
              orders.push(...nestedOrders);
            }
          }
        }
      }
    }
  }
  
  return orders;
}

// Email transporter configuration
// Note: You'll need to configure this with your SMTP settings
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: process.env.SMTP_PORT || 587,
  secure: false, // true for 465, false for other ports
  auth: {
    user: process.env.SMTP_USER || 'your-email@gmail.com',
    pass: process.env.SMTP_PASS || 'your-app-password'
  }
});

// Load email template
let emailTemplate = '';
try {
  emailTemplate = fs.readFileSync(path.join(__dirname, 'email-template.html'), 'utf8');
} catch (error) {
  console.warn('Warning: Could not load email-template.html, using default template');
  emailTemplate = `
    <html>
      <body>
        <h2>Order Status Update</h2>
        <p>Dear Customer,</p>
        <p>This is an update regarding your order that was paid more than 24 hours ago.</p>
        <p>If you have any questions, please contact our support team.</p>
        <p>Best regards,<br>Your Company</p>
      </body>
    </html>
  `;
}

// Function to send email to customer
async function sendEmailToCustomer(customerEmail) {
  try {
    const mailOptions = {
      from: process.env.SMTP_USER || 'your-email@gmail.com',
      to: customerEmail,
      subject: 'Order Update',
      html: emailTemplate
    };
    
    const info = await transporter.sendMail(mailOptions);
    console.log('Email sent:', info.messageId);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error('Error sending email:', error);
    return { success: false, error: error.message };
  }
}

// XML parsing endpoint
app.post('/parse-xml', upload.single('xmlfile'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No XML file provided' });
    }

    const filePath = req.file.path;
    
    // Read the uploaded file
    const xmlData = fs.readFileSync(filePath, 'utf8');
    
    // Parse XML
    const parser = new xml2js.Parser();
    parser.parseString(xmlData, (err, result) => {
      // Clean up uploaded file
      fs.unlinkSync(filePath);
      
      if (err) {
        return res.status(400).json({ 
          error: 'Failed to parse XML', 
          details: err.message 
        });
      }

      // Extract all orders from XML
      const orders = extractOrders(result);
      
      if (orders.length === 0) {
        return res.status(400).json({ 
          error: 'No orders found in XML',
          parsed: result
        });
      }
      
      // Process all orders
      const processOrder = async (order) => {
        const orderStatus = findField(order, 'Order status');
        const orderDateTime = findField(order, 'Order date/time');
        const customerEmail = findField(order, 'Customer email');
        
        // Validate required fields - throw error if any are missing
        const missingFields = [];
        if (!orderStatus) missingFields.push('Order status');
        if (!orderDateTime) missingFields.push('Order date/time');
        if (!customerEmail) missingFields.push('Customer email');
        
        if (missingFields.length > 0) {
          throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
        }
        
        const orderResult = {
          orderStatus: orderStatus,
          orderDateTime: orderDateTime,
          customerEmail: customerEmail,
          processed: false,
          message: ''
        };
        
        // Check if status is PAID
        if (orderStatus && orderStatus.toUpperCase() === 'PAID') {
          if (orderDateTime) {
            // Parse the order date
            const orderDate = new Date(orderDateTime);
            
            // Validate date
            if (isNaN(orderDate.getTime())) {
              orderResult.message = 'Invalid Order date/time format';
              return orderResult;
            }
            
            const now = new Date();
            const hoursDiff = (now - orderDate) / (1000 * 60 * 60); // Difference in hours
            
            // Check if order date is more than 24 hours ago
            if (hoursDiff > 24) {
              if (customerEmail) {
                // Send email to customer
                try {
                  const emailResult = await sendEmailToCustomer(customerEmail);
                  orderResult.emailSent = emailResult;
                  orderResult.processed = true;
                  orderResult.message = 'Email sent successfully';
                } catch (emailError) {
                  orderResult.emailError = emailError.message;
                  orderResult.message = 'Failed to send email';
                }
              } else {
                orderResult.emailError = 'Customer email not found';
                orderResult.message = 'Customer email not found';
              }
            } else {
              orderResult.message = 'Order is PAID but less than 24 hours old';
            }
          } else {
            orderResult.message = 'Order status is PAID but Order date/time not found';
          }
        } else {
          orderResult.message = 'Order status is not PAID';
        }
        
        return orderResult;
      };
      
      // Process all orders in parallel
      Promise.allSettled(orders.map(processOrder))
        .then(results => {
          const processedOrders = results.map((result, index) => {
            if (result.status === 'fulfilled') {
              return result.value;
            } else {
              // Handle rejected promises (errors)
              return {
                error: result.reason.message || 'Unknown error',
                processed: false,
                message: `Error processing order: ${result.reason.message}`
              };
            }
          });
          
          const response = {
            success: true,
            filename: req.file.originalname,
            totalOrders: orders.length,
            processedOrders: processedOrders,
            summary: {
              total: orders.length,
              paid: processedOrders.filter(o => o.orderStatus && o.orderStatus.toUpperCase() === 'PAID').length,
              emailsSent: processedOrders.filter(o => o.emailSent && o.emailSent.success).length,
              emailsFailed: processedOrders.filter(o => o.emailError || o.error).length,
              errors: processedOrders.filter(o => o.error).length
            }
          };
          
          res.json(response);
        })
        .catch(error => {
          res.status(500).json({
            error: 'Error processing orders',
            details: error.message
          });
        });
    });
  } catch (error) {
    // Clean up file if it exists
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    
    res.status(500).json({ 
      error: 'Server error', 
      details: error.message 
    });
  }
});

// Health check endpoint
app.get('/', (req, res) => {
  res.json({ 
    message: 'Express XML Parser Service',
    endpoint: 'POST /parse-xml',
    usage: 'Upload an XML file using form-data with key "xmlfile"'
  });
});

app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
  console.log(`Upload XML files to: POST http://localhost:${port}/parse-xml`);
});
