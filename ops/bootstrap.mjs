import {randomBytes} from 'node:crypto'
import {writeFile} from 'node:fs/promises'

// Never overwrite credentials belonging to a running cluster or its data volume.
const secret=()=>randomBytes(24).toString('hex')
try {
  await writeFile(new URL('../.env',import.meta.url),
    ['RELAY_OWNER_PASSWORD','RELAY_DB_PASSWORD','GRAFANA_PASSWORD'].map(k=>k+'='+secret()+'\n').join(''),
    {flag:'wx',mode:0o600})
  console.log('Created local credentials in .env. Keep this file private and paired with the database volume.')
} catch(error) {
  if(error.code!=='EEXIST') throw error
  console.log('Using existing .env.')
}
