export interface Mapping {
  /** Pasta local relativa à raiz do projeto ('' é a própria raiz). */
  local: string;
  /** Caminho remoto relativo à Raiz do servidor ('' é a própria raiz). */
  remote: string;
}

export type ConnectionConfig =
  | { kind: 'alias'; alias: string }
  | { kind: 'inline'; host: string; port: number; username: string; privateKey?: string };

export interface Server {
  name: string;
  isDefault: boolean;
  root: string;
  connection: ConnectionConfig;
  mappings: Mapping[];
  exclude: string[];
}

export interface Config {
  exclude: string[];
  servers: Server[];
}
