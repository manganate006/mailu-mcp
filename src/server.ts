/**
 * Mailu MCP server — logique (sans effet de bord au chargement).
 * -------------------------------------------------------------
 * Wraps the Mailu admin REST API (/api/v1) so that Claude can administer a
 * self-hosted Mailu mail server: domains, users, aliases, alternatives, relays
 * and domain managers/DKIM.
 *
 * Auth: Mailu expects the raw API token in the `Authorization` header
 * (apiKey scheme, NOT `Bearer <token>`). Configured server-side via API_TOKEN.
 *
 * Le point d'entree executable est src/index.ts (il importe et lance ce module).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosInstance } from 'axios';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

// ---------------------------------------------------------------------------
// Logger (enabled with MAILU_MCP_DEBUG=true, writes to stderr only)
// ---------------------------------------------------------------------------
class Logger {
  private enabled: boolean;
  constructor() {
    this.enabled = process.env.MAILU_MCP_DEBUG === 'true';
  }
  log(message: string, data?: any) {
    if (!this.enabled) return;
    console.error(`[MAILU-MCP] ${new Date().toISOString()} - ${message}`);
    if (data !== undefined) console.error(JSON.stringify(data, null, 2));
  }
  error(message: string, error?: any) {
    console.error(`[MAILU-MCP ERROR] ${new Date().toISOString()} - ${message}`);
    if (error) console.error(error?.stack || error);
  }
}
const logger = new Logger();

// ---------------------------------------------------------------------------
// HTTP client for the Mailu REST API
// ---------------------------------------------------------------------------
export class MailuClient {
  private axios: AxiosInstance;

  constructor(baseUrl: string, token: string) {
    // Normalise: strip trailing slash so path joins are predictable.
    const baseURL = baseUrl.replace(/\/+$/, '');
    this.axios = axios.create({
      baseURL,
      headers: {
        // Mailu apiKey scheme: raw token in Authorization (no "Bearer" prefix)
        Authorization: token,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
      // Mailu returns JSON error bodies with 4xx; let us format them ourselves.
      validateStatus: () => true,
    });
  }

  /** Low-level request. Returns parsed data or throws a formatted Error. */
  async req(method: string, path: string, data?: unknown): Promise<any> {
    const url = path.startsWith('/') ? path : `/${path}`;
    logger.log(`${method.toUpperCase()} ${url}`, data);
    const res = await this.axios.request({ method, url, data });
    logger.log(`<- ${res.status} ${url}`);
    if (res.status >= 200 && res.status < 300) {
      return res.data;
    }
    // Build a helpful error message from the Mailu response body.
    const body = res.data;
    let detail: string;
    if (body && typeof body === 'object') {
      detail = body.message || body.error || body.code || JSON.stringify(body);
    } else {
      detail = String(body ?? '');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Auth refuse (HTTP ${res.status}) : verifiez MAILU_API_TOKEN et que API=true cote serveur. ${detail}`
      );
    }
    throw new Error(`Mailu API ${res.status} sur ${method.toUpperCase()} ${url}: ${detail}`);
  }

  // Path segment encoder for identifiers (emails, domains, names).
  static seg(v: string): string {
    return encodeURIComponent(v);
  }
}

// ---------------------------------------------------------------------------
// Zod input schemas (converted to JSON Schema for MCP tool declarations)
// ---------------------------------------------------------------------------
const Empty = z.object({});

// Domains
const DomainCreate = z.object({
  name: z.string().describe('Nom de domaine a creer, ex: example.com. Doit etre unique (409 si deja existant).'),
  comment: z.string().optional().describe('Note libre affichee dans l interface admin.'),
  max_users: z.number().int().optional().describe('Nombre max de boites mail. -1 = illimite. Defaut Mailu si omis.'),
  max_aliases: z.number().int().optional().describe('Nombre max d alias. -1 = illimite. Defaut Mailu si omis.'),
  max_quota_bytes: z.number().int().optional().describe('Quota total du domaine en octets. -1 = illimite.'),
  signup_enabled: z.boolean().optional().describe('Autorise l auto-inscription publique de boites sur ce domaine. Defaut false.'),
  alternatives: z.array(z.string()).optional().describe('Domaines alternatifs (alias de domaine) a associer des la creation.'),
});
const DomainName = z.object({ domain: z.string().describe('Nom de domaine exact, ex: example.com (sensible a la casse selon Mailu).') });
const DomainUpdate = z.object({
  domain: z.string().describe('Nom de domaine existant a modifier. 404 si introuvable.'),
  comment: z.string().optional().describe('Remplace la note existante.'),
  max_users: z.number().int().optional().describe('Nouveau nombre max de boites. -1 = illimite.'),
  max_aliases: z.number().int().optional().describe('Nouveau nombre max d alias. -1 = illimite.'),
  max_quota_bytes: z.number().int().optional().describe('Nouveau quota total en octets. -1 = illimite.'),
  signup_enabled: z.boolean().optional().describe('Active/desactive l auto-inscription publique sur ce domaine.'),
  alternatives: z.array(z.string()).optional().describe('Remplace la liste des domaines alternatifs associes.'),
});
const DomainManagerCreate = z.object({
  domain: z.string().describe('Nom de domaine cible. Doit deja exister.'),
  user_email: z.string().describe('Email de l utilisateur a nommer gestionnaire. Doit correspondre a une boite existante.'),
});
const DomainManagerRef = z.object({
  domain: z.string().describe('Nom de domaine cible.'),
  email: z.string().describe('Email du gestionnaire a verifier/retirer.'),
});

// Users
const userBody = {
  comment: z.string().optional().describe('Note libre affichee dans l interface admin.'),
  quota_bytes: z.number().int().optional().describe('Quota de la boite en octets. -1 = illimite. Defaut Mailu si omis.'),
  global_admin: z.boolean().optional().describe('Accorde les droits d administration globale Mailu a cette boite. Defaut false.'),
  enabled: z.boolean().optional().describe('Boite active. false = boite desactivee (connexion/reception refusees). Defaut true.'),
  enable_imap: z.boolean().optional().describe('Autorise l acces IMAP a cette boite. Defaut true.'),
  enable_pop: z.boolean().optional().describe('Autorise l acces POP3 a cette boite. Defaut true.'),
  allow_spoofing: z.boolean().optional().describe('Autorise cette boite a emettre avec un expediteur different de son adresse (usurpation controlee). Defaut false.'),
  forward_enabled: z.boolean().optional().describe('Active la redirection automatique vers forward_destination. Defaut false.'),
  forward_destination: z.array(z.string()).optional().describe('Liste d adresses email destinataires de la redirection (utilise si forward_enabled=true).'),
  forward_keep: z.boolean().optional().describe('Si true, conserve une copie du message dans la boite en plus de la redirection. Defaut true.'),
  reply_enabled: z.boolean().optional().describe('Active la reponse automatique (message d absence). Defaut false.'),
  reply_subject: z.string().optional().describe('Sujet du message de reponse automatique.'),
  reply_body: z.string().optional().describe('Corps du message de reponse automatique.'),
  reply_startdate: z.string().optional().describe('Debut de periode de la reponse automatique. Format YYYY-MM-DD.'),
  reply_enddate: z.string().optional().describe('Fin de periode de la reponse automatique. Format YYYY-MM-DD.'),
  displayed_name: z.string().optional().describe('Nom affiche (From) de la boite, ex: "Jean Dupont".'),
  spam_enabled: z.boolean().optional().describe('Active le filtrage anti-spam pour cette boite. Defaut true.'),
  spam_mark_as_read: z.boolean().optional().describe('Marque automatiquement les messages detectes comme spam en tant que lus. Defaut false.'),
  spam_threshold: z.number().int().optional().describe('Seuil de score (entier) au-dela duquel un message est classe spam. Plus bas = plus agressif.'),
};
const UserCreate = z.object({
  email: z.string().describe('Adresse email complete de la nouvelle boite, ex: user@example.com. Le domaine doit deja exister (creer avec mailu_create_domain sinon). 409 si l adresse existe deja.'),
  raw_password: z.string().describe('Mot de passe en clair de la boite (sera hache cote Mailu, jamais stocke ni renvoye en clair).'),
  ...userBody,
});
const UserEmail = z.object({ email: z.string().describe('Adresse email exacte de la boite cible.') });
const UserUpdate = z.object({
  email: z.string().describe('Adresse email de la boite existante a modifier. 404 si introuvable.'),
  raw_password: z.string().optional().describe('Nouveau mot de passe en clair. Omettre pour conserver le mot de passe actuel.'),
  ...userBody,
});

// Aliases
const AliasCreate = z.object({
  email: z.string().describe('Adresse complete de l alias a creer, ex: contact@example.com. Le domaine doit deja exister. 409 si l adresse existe deja (alias ou boite).'),
  destination: z.array(z.string()).describe('Liste des adresses email vers lesquelles rediriger les messages recus sur cet alias.'),
  comment: z.string().optional().describe('Note libre affichee dans l interface admin.'),
  wildcard: z.boolean().optional().describe('Si true, l alias capture toute adresse locale sous ce nom (ex: *@example.com). Defaut false.'),
});
const AliasRef = z.object({ alias: z.string().describe('Adresse email exacte de l alias cible.') });
const AliasUpdate = z.object({
  alias: z.string().describe('Adresse email de l alias existant a modifier. 404 si introuvable.'),
  destination: z.array(z.string()).optional().describe('Remplace la liste complete des destinations de redirection.'),
  comment: z.string().optional().describe('Remplace la note existante.'),
  wildcard: z.boolean().optional().describe('Active/desactive le mode wildcard de l alias.'),
});
const AliasByDomain = z.object({
  domain: z.string().describe('Nom de domaine dont on veut les alias ayant une destination correspondante.'),
});

// Alternatives
const AlternativeCreate = z.object({
  name: z.string().describe('Nom du domaine alternatif a creer, ex: alt.example.com. 409 si deja existant.'),
  domain: z.string().describe('Domaine principal existant auquel rattacher cet alternatif (doit deja exister).'),
});
const AlternativeRef = z.object({ alt: z.string().describe('Nom exact du domaine alternatif cible.') });

// Relays
const RelayCreate = z.object({
  name: z.string().describe('Nom du relay a creer, generalement le domaine dont le courrier est relaye. 409 si deja existant.'),
  smtp: z.string().optional().describe('Hote (et port eventuel) du serveur SMTP cible vers lequel relayer, ex: smtp.example.com.'),
  comment: z.string().optional().describe('Note libre affichee dans l interface admin.'),
});
const RelayRef = z.object({ name: z.string().describe('Nom exact du relay cible.') });
const RelayUpdate = z.object({
  name: z.string().describe('Nom du relay existant a modifier. 404 si introuvable.'),
  smtp: z.string().optional().describe('Nouvel hote SMTP cible.'),
  comment: z.string().optional().describe('Remplace la note existante.'),
});

// Generic escape hatch
const GenericRequest = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).describe('Methode HTTP'),
  path: z.string().describe('Chemin relatif a /api/v1, ex: /domain/example.com'),
  body: z.any().optional().describe('Corps JSON (pour POST/PUT/PATCH)'),
});

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------
type Handler = (client: MailuClient, args: any) => Promise<any>;

export interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodType<any>;
  handler: Handler;
}

const S = MailuClient.seg;

export const TOOLS: ToolDef[] = [
  // ---- Domains ----
  {
    name: 'mailu_list_domains',
    description: 'Liste tous les domaines mail geres par Mailu. Lecture seule, aucun effet de bord. Point de depart typique avant toute action sur un domaine.',
    schema: Empty,
    handler: (c) => c.req('GET', '/domain'),
  },
  {
    name: 'mailu_get_domain',
    description: 'Recupere les details d un domaine (quotas, alternatives, alias...). Lecture seule. 404 si le domaine n existe pas.',
    schema: DomainName,
    handler: (c, a) => c.req('GET', `/domain/${S(a.domain)}`),
  },
  {
    name: 'mailu_create_domain',
    description: 'Cree un nouveau domaine mail. Prealable obligatoire avant de creer des boites (mailu_create_user) ou alias sur ce domaine. Echoue en 409 si le domaine existe deja.',
    schema: DomainCreate,
    handler: (c, a) => c.req('POST', '/domain', a),
  },
  {
    name: 'mailu_update_domain',
    description: 'Met a jour un domaine existant (quotas, commentaire, signup, alternatives). Modification partielle: seuls les champs fournis sont ecrases, les autres sont conserves. 404 si le domaine n existe pas.',
    schema: DomainUpdate,
    handler: (c, a) => {
      const { domain, ...body } = a;
      return c.req('PATCH', `/domain/${S(domain)}`, body);
    },
  },
  {
    name: 'mailu_delete_domain',
    description: 'Supprime definitivement un domaine ainsi que toutes ses boites mail et alias associes (suppression en cascade). Irreversible: aucune corbeille. 404 si le domaine n existe pas. A utiliser avec prudence, prefer une confirmation explicite de l utilisateur.',
    schema: DomainName,
    handler: (c, a) => c.req('DELETE', `/domain/${S(a.domain)}`),
  },
  {
    name: 'mailu_generate_domain_dkim',
    description: 'Genere (ou regenere) les cles DKIM/DMARC d un domaine. Ecrase toute cle DKIM existante: les anciens enregistrements DNS publies deviennent invalides tant que le nouveau DNS DKIM n est pas republie. 404 si le domaine n existe pas.',
    schema: DomainName,
    handler: (c, a) => c.req('POST', `/domain/${S(a.domain)}/dkim`),
  },
  {
    name: 'mailu_list_domain_users',
    description: 'Liste les boites mail (users) appartenant a un domaine donne. Lecture seule. 404 si le domaine n existe pas.',
    schema: DomainName,
    handler: (c, a) => c.req('GET', `/domain/${S(a.domain)}/users`),
  },
  {
    name: 'mailu_list_domain_managers',
    description: 'Liste les utilisateurs ayant le role de gestionnaire (manager) d un domaine. Lecture seule. 404 si le domaine n existe pas.',
    schema: DomainName,
    handler: (c, a) => c.req('GET', `/domain/${S(a.domain)}/manager`),
  },
  {
    name: 'mailu_create_domain_manager',
    description: 'Nomme un utilisateur existant gestionnaire d un domaine (droits d administration limites a ce domaine). L utilisateur (user_email) doit deja exister en tant que boite mail. N est pas cumulable en double: un manager deja nomme reste inchange.',
    schema: DomainManagerCreate,
    handler: (c, a) => c.req('POST', `/domain/${S(a.domain)}/manager`, { user_email: a.user_email }),
  },
  {
    name: 'mailu_get_domain_manager',
    description: 'Verifie si un email donne est gestionnaire d un domaine donne. Lecture seule. 404 si l email n est pas gestionnaire de ce domaine (ou si le domaine n existe pas).',
    schema: DomainManagerRef,
    handler: (c, a) => c.req('GET', `/domain/${S(a.domain)}/manager/${S(a.email)}`),
  },
  {
    name: 'mailu_delete_domain_manager',
    description: 'Retire le role de gestionnaire d un domaine a un email donne. Ne supprime pas la boite mail elle-meme, seulement ses droits de gestion sur ce domaine. 404 si l email n etait pas gestionnaire.',
    schema: DomainManagerRef,
    handler: (c, a) => c.req('DELETE', `/domain/${S(a.domain)}/manager/${S(a.email)}`),
  },

  // ---- Users ----
  {
    name: 'mailu_list_users',
    description: 'Liste toutes les boites mail (users) de toutes les instances, tous domaines confondus. Lecture seule. Pour une seule boite, preferer mailu_get_user; pour un seul domaine, preferer mailu_list_domain_users.',
    schema: Empty,
    handler: (c) => c.req('GET', '/user'),
  },
  {
    name: 'mailu_get_user',
    description: 'Recupere les details d une boite mail par son adresse (quota, options IMAP/POP, forward, reponse auto...). Lecture seule. 404 si la boite n existe pas.',
    schema: UserEmail,
    handler: (c, a) => c.req('GET', `/user/${S(a.email)}`),
  },
  {
    name: 'mailu_create_user',
    description: 'Cree une boite mail (email + mot de passe + options optionnelles: quota, forward, reponse automatique, filtrage spam...). Le domaine de l email doit deja exister (mailu_create_domain d abord). Echoue en 409 si l adresse existe deja.',
    schema: UserCreate,
    handler: (c, a) => c.req('POST', '/user', a),
  },
  {
    name: 'mailu_update_user',
    description: 'Met a jour une boite mail existante (mot de passe, quota, forward, reponse auto, activation...). Modification partielle: seuls les champs fournis sont ecrases, les autres sont conserves. 404 si la boite n existe pas.',
    schema: UserUpdate,
    handler: (c, a) => {
      const { email, ...body } = a;
      return c.req('PATCH', `/user/${S(email)}`, body);
    },
  },
  {
    name: 'mailu_delete_user',
    description: 'Supprime definitivement une boite mail et tous ses messages. Irreversible: aucune corbeille. Les alias pointant vers cette adresse ne sont pas supprimes mais deviennent des destinations mortes. 404 si la boite n existe pas.',
    schema: UserEmail,
    handler: (c, a) => c.req('DELETE', `/user/${S(a.email)}`),
  },

  // ---- Aliases ----
  {
    name: 'mailu_list_aliases',
    description: 'Liste tous les alias (redirections), tous domaines confondus. Lecture seule. Pour filtrer par domaine de destination, preferer mailu_list_aliases_by_domain.',
    schema: Empty,
    handler: (c) => c.req('GET', '/alias'),
  },
  {
    name: 'mailu_get_alias',
    description: 'Recupere les details d un alias par son adresse (destinations, wildcard, commentaire). Lecture seule. 404 si l alias n existe pas.',
    schema: AliasRef,
    handler: (c, a) => c.req('GET', `/alias/${S(a.alias)}`),
  },
  {
    name: 'mailu_list_aliases_by_domain',
    description: 'Liste les alias dont au moins une destination appartient au domaine donne. Lecture seule. Utile pour auditer les redirections entrantes d un domaine.',
    schema: AliasByDomain,
    handler: (c, a) => c.req('GET', `/alias/destination/${S(a.domain)}`),
  },
  {
    name: 'mailu_create_alias',
    description: 'Cree un alias (redirection d une adresse vers une ou plusieurs destinations). Le domaine de l alias doit deja exister. Echoue en 409 si l adresse est deja utilisee par un alias ou une boite.',
    schema: AliasCreate,
    handler: (c, a) => c.req('POST', '/alias', a),
  },
  {
    name: 'mailu_update_alias',
    description: 'Met a jour un alias existant (destinations, wildcard, commentaire). Modification partielle: seuls les champs fournis sont ecrases, les autres sont conserves. 404 si l alias n existe pas.',
    schema: AliasUpdate,
    handler: (c, a) => {
      const { alias, ...body } = a;
      return c.req('PATCH', `/alias/${S(alias)}`, body);
    },
  },
  {
    name: 'mailu_delete_alias',
    description: 'Supprime definitivement un alias. Irreversible. N affecte pas les boites mail destinataires. 404 si l alias n existe pas.',
    schema: AliasRef,
    handler: (c, a) => c.req('DELETE', `/alias/${S(a.alias)}`),
  },

  // ---- Alternatives ----
  {
    name: 'mailu_list_alternatives',
    description: 'Liste tous les domaines alternatifs geres (domaines secondaires acceptes en reception pour un domaine principal). Lecture seule.',
    schema: Empty,
    handler: (c) => c.req('GET', '/alternative'),
  },
  {
    name: 'mailu_get_alternative',
    description: 'Recupere les details d un domaine alternatif (domaine principal associe). Lecture seule. 404 si l alternatif n existe pas.',
    schema: AlternativeRef,
    handler: (c, a) => c.req('GET', `/alternative/${S(a.alt)}`),
  },
  {
    name: 'mailu_create_alternative',
    description: 'Ajoute un domaine alternatif rattache a un domaine principal existant: le courrier adresse a ce domaine alternatif sera traite comme s il etait adresse au domaine principal. Le domaine principal doit deja exister. Echoue en 409 si l alternatif existe deja.',
    schema: AlternativeCreate,
    handler: (c, a) => c.req('POST', '/alternative', a),
  },
  {
    name: 'mailu_delete_alternative',
    description: 'Supprime definitivement un domaine alternatif. Irreversible. Le domaine principal et ses boites/alias ne sont pas affectes, seul le rattachement alternatif disparait. 404 si l alternatif n existe pas.',
    schema: AlternativeRef,
    handler: (c, a) => c.req('DELETE', `/alternative/${S(a.alt)}`),
  },

  // ---- Relays ----
  {
    name: 'mailu_list_relays',
    description: 'Liste tous les relays configures (domaines dont le courrier est retransmis vers un serveur SMTP externe plutot que livre localement). Lecture seule.',
    schema: Empty,
    handler: (c) => c.req('GET', '/relay'),
  },
  {
    name: 'mailu_get_relay',
    description: 'Recupere les details d un relay par son nom (hote SMTP cible, commentaire). Lecture seule. 404 si le relay n existe pas.',
    schema: RelayRef,
    handler: (c, a) => c.req('GET', `/relay/${S(a.name)}`),
  },
  {
    name: 'mailu_create_relay',
    description: 'Cree un relay: le courrier recu pour ce nom (domaine) sera retransmis vers l hote SMTP cible au lieu d etre livre a une boite locale. Echoue en 409 si un relay du meme nom existe deja; attention aux conflits avec un domaine local du meme nom.',
    schema: RelayCreate,
    handler: (c, a) => c.req('POST', '/relay', a),
  },
  {
    name: 'mailu_update_relay',
    description: 'Met a jour un relay existant (hote SMTP cible, commentaire). Modification partielle: seuls les champs fournis sont ecrases, les autres sont conserves. 404 si le relay n existe pas.',
    schema: RelayUpdate,
    handler: (c, a) => {
      const { name, ...body } = a;
      return c.req('PATCH', `/relay/${S(name)}`, body);
    },
  },
  {
    name: 'mailu_delete_relay',
    description: 'Supprime definitivement un relay. Irreversible: le courrier pour ce nom cessera d etre retransmis et sera rejete (ou traite comme domaine local s il en existe un). 404 si le relay n existe pas.',
    schema: RelayRef,
    handler: (c, a) => c.req('DELETE', `/relay/${S(a.name)}`),
  },

  // ---- Generic escape hatch ----
  {
    name: 'mailu_request',
    description:
      'Appel HTTP generique et non valide a l API admin Mailu (/api/v1), a utiliser uniquement quand aucun autre outil mailu_* ne couvre le besoin. ' +
      'Aucune verification de schema: les effets (y compris destructifs) dependent entierement de method/path/body fournis et de l API Mailu elle-meme. Preferer un outil specifique des qu il existe.',
    schema: GenericRequest,
    handler: (c, a) => c.req(a.method, a.path, a.body),
  },
];

/** Convertit un schema Zod en JSON Schema (objet) pour la declaration MCP. */
export function toJsonSchema(schema: z.ZodType<any>): any {
  const js: any = zodToJsonSchema(schema, { $refStrategy: 'none' });
  if (typeof js === 'object' && js !== null && !('type' in js)) {
    return { ...js, type: 'object' };
  }
  return js;
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------
export class MailuMCPServer {
  private server: Server;
  private client: MailuClient;

  constructor() {
    this.server = new Server(
      { name: 'mailu-mcp', version: '1.0.2' },
      { capabilities: { tools: {} } }
    );

    const baseUrl = process.env.MAILU_API_URL || 'https://localhost/api/v1';
    const token = process.env.MAILU_API_TOKEN || '';
    if (!token) {
      logger.error('MAILU_API_TOKEN manquant : les appels echoueront (401).');
    }
    logger.log(`Init MailuClient sur ${baseUrl}`);
    this.client = new MailuClient(baseUrl, token);

    this.setupHandlers();
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: toJsonSchema(t.schema),
      })),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: rawArgs } = request.params;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        return { content: [{ type: 'text', text: `Outil inconnu: ${name}` }], isError: true };
      }
      try {
        const args = tool.schema.parse(rawArgs ?? {});
        const data = await tool.handler(this.client, args);
        return {
          content: [
            { type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) },
          ],
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`Echec outil ${name}`, error);
        return { content: [{ type: 'text', text: JSON.stringify({ error: msg }, null, 2) }], isError: true };
      }
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    logger.log('Server started');
    console.error('Mailu MCP server v1.0.2 running on stdio');
  }
}
