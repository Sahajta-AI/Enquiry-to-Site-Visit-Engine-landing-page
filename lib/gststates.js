// Place of supply for the GST invoice (Fee flow 11): the buyer's state decides CGST+SGST (inside Karnataka, where
// Sahajta is registered) or IGST (any other state). From the GSTIN's first two digits when there is one, otherwise
// from the project city. An unknown city gives '' (the invoice note then asks Shubhang to check the state).

// GST state codes -> the state's name as Odoo lists it ("Karnataka (IN)" is matched by "Karnataka")
const BY_CODE = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh'
};

// Cities where residential developers who run Meta ads usually are (lowercase, common spellings)
const CITY = {
  bengaluru: 'Karnataka', bangalore: 'Karnataka', mysuru: 'Karnataka', mysore: 'Karnataka', mangaluru: 'Karnataka', mangalore: 'Karnataka', hubli: 'Karnataka', hubballi: 'Karnataka', belgaum: 'Karnataka', belagavi: 'Karnataka',
  mumbai: 'Maharashtra', bombay: 'Maharashtra', pune: 'Maharashtra', thane: 'Maharashtra', 'navi mumbai': 'Maharashtra', nagpur: 'Maharashtra', nashik: 'Maharashtra', aurangabad: 'Maharashtra', kalyan: 'Maharashtra', panvel: 'Maharashtra',
  delhi: 'Delhi', 'new delhi': 'Delhi', gurgaon: 'Haryana', gurugram: 'Haryana', faridabad: 'Haryana', sonipat: 'Haryana', panipat: 'Haryana',
  noida: 'Uttar Pradesh', 'greater noida': 'Uttar Pradesh', ghaziabad: 'Uttar Pradesh', lucknow: 'Uttar Pradesh', kanpur: 'Uttar Pradesh', agra: 'Uttar Pradesh', varanasi: 'Uttar Pradesh',
  hyderabad: 'Telangana', secunderabad: 'Telangana', warangal: 'Telangana',
  chennai: 'Tamil Nadu', madras: 'Tamil Nadu', coimbatore: 'Tamil Nadu', madurai: 'Tamil Nadu', trichy: 'Tamil Nadu', tiruchirappalli: 'Tamil Nadu', salem: 'Tamil Nadu',
  kolkata: 'West Bengal', calcutta: 'West Bengal', howrah: 'West Bengal', siliguri: 'West Bengal',
  ahmedabad: 'Gujarat', surat: 'Gujarat', vadodara: 'Gujarat', baroda: 'Gujarat', rajkot: 'Gujarat', gandhinagar: 'Gujarat',
  jaipur: 'Rajasthan', udaipur: 'Rajasthan', jodhpur: 'Rajasthan', kota: 'Rajasthan',
  kochi: 'Kerala', cochin: 'Kerala', thiruvananthapuram: 'Kerala', trivandrum: 'Kerala', kozhikode: 'Kerala', calicut: 'Kerala', thrissur: 'Kerala',
  chandigarh: 'Chandigarh', mohali: 'Punjab', ludhiana: 'Punjab', amritsar: 'Punjab', jalandhar: 'Punjab', zirakpur: 'Punjab',
  indore: 'Madhya Pradesh', bhopal: 'Madhya Pradesh', gwalior: 'Madhya Pradesh', jabalpur: 'Madhya Pradesh',
  visakhapatnam: 'Andhra Pradesh', vizag: 'Andhra Pradesh', vijayawada: 'Andhra Pradesh', guntur: 'Andhra Pradesh', tirupati: 'Andhra Pradesh',
  bhubaneswar: 'Odisha', cuttack: 'Odisha', patna: 'Bihar', ranchi: 'Jharkhand', jamshedpur: 'Jharkhand', raipur: 'Chhattisgarh',
  dehradun: 'Uttarakhand', goa: 'Goa', panaji: 'Goa', guwahati: 'Assam', srinagar: 'Jammu and Kashmir', jammu: 'Jammu and Kashmir'
};

function fromGstin(gstin) { return BY_CODE[String(gstin || '').slice(0, 2)] || ''; }
function fromCity(city) { return CITY[String(city || '').trim().toLowerCase().replace(/\s+/g, ' ')] || ''; }
function stateFor({ gstin, city }) { return fromGstin(gstin) || fromCity(city); }

module.exports = { stateFor, fromGstin, fromCity, BY_CODE };
