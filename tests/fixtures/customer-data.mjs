// Public test material; never use these keys outside disposable fixtures.
import {decryptCustomerResponse,customerEmailLookup} from '../../lib/server/customerData.js';
process.env.CUSTOMER_DATA_ACTIVE_KEY='fixture';
process.env.CUSTOMER_DATA_KEYS=JSON.stringify({fixture:Buffer.alloc(32,17).toString('base64')});
process.env.CUSTOMER_DATA_LOOKUP_KEY=Buffer.alloc(32,23).toString('base64');
export const decodedBody=(body,table='booking_appointments')=>body?decryptCustomerResponse(table,JSON.parse(body)):null;
export const lookupQuery=email=>`in.(${customerEmailLookup(email)},`;
