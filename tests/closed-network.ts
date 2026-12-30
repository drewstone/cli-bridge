import { createSocket } from 'node:dgram'

/** Whether the kernel has a route to `address`. A UDP `connect` looks the route up and sends nothing. */
const routed = (type: 'udp4' | 'udp6', address: string) => new Promise<boolean>((resolve) => {
  const socket = createSocket(type)
  socket.connect(443, address, (error?: Error) => { socket.close(); resolve(!error) })
})

/** Whether this process has no way out: tried, on IPv4 and IPv6, not taken from a setting that claims it. */
export async function networkIsClosed(): Promise<boolean> {
  return !(await routed('udp4', '1.1.1.1')) && !(await routed('udp6', '2606:4700:4700::1111'))
}
