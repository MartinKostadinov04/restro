// For scripts/staging-rehearsal.sh: lets the database tests, which only talk to this machine, reach
// the rehearsal's database through its own Unix socket. The container's network rules stay as shipped.
//
//   socket-door.mjs <socket file> <port>
import { connect, createServer } from 'node:net'

const [socketFile, port] = process.argv.slice(2)
if (socketFile === undefined) throw new Error('usage: socket-door.mjs <socket file> <port>')
createServer((visitor) => {
  const database = connect(socketFile)
  const close = () => {
    visitor.destroy()
    database.destroy()
  }
  visitor.on('error', close).on('close', close)
  database.on('error', close).on('close', close)
  visitor.pipe(database).pipe(visitor)
}).listen(Number(port), '127.0.0.1')
