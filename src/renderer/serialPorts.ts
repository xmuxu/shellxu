import type { PortInfo } from '../shared/model';

/** COM ports are ordered by their numeric suffix rather than lexicographically. */
export function sortComPorts(ports: PortInfo[]): PortInfo[] {
  return [...new Map(ports.map((port) => [port.path.toLowerCase(), port])).values()]
    .filter((port) => /^COM\d+$/i.test(port.path))
    .sort((a, b) => {
      const numberA = Number(a.path.slice(3));
      const numberB = Number(b.path.slice(3));
      return numberA - numberB || a.path.localeCompare(b.path);
    });
}
