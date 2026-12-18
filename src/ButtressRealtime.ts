/**
 * Buttress Crag
 * Copyright (C) 2016-2024 Data People Connected LTD.
 * <https://www.dpc-ltd.com/>
 *
 * This file is part of Buttress Crag.
 * Buttress Crag is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public Licence as published by the Free Software
 * Foundation, either version 3 of the Licence, or (at your option) any later version.
 * Buttress Crag is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU Affero General Public Licence for more details.
 * You should have received a copy of the GNU Affero General Public Licence along with
 * this program. If not, see <http://www.gnu.org/licenses/>.
 */

import { io, type Socket } from 'socket.io-client';

import { Logger, LogLevel } from './Logger.js';

import { customButtressStoreInterface, EventDataDataServiceLoadById } from './ButtressDbService.js';

import { Settings, Camelize } from './helpers.js';

interface PathParts {
  collectionName: string;
  id: string;
}

export default class ButtressDataRealtime {
  private _logger: Logger;

  private _store: customButtressStoreInterface;

  private _settings: Settings;

  private _socket: any;

  private _dispatchCustomEvent: (type: string, init: CustomEventInit) => void;

  // May return a promise, which nothing waits for: a failure is logged.
  private _loadById: (detail: EventDataDataServiceLoadById) => unknown;

  private _isConnected: boolean = false;

  // What bjs-connection-changed last said.
  private _reported?: boolean;

  // Survives replacing the socket: updates sent while this instance had no connection are lost either way.
  private _hasConnected: boolean = false;

  private readonly _rxEvents: string[] = ['db-activity'];

  constructor(
    store: customButtressStoreInterface,
    settings: Settings,
    dispatchCustomEvent: (type: string, init: CustomEventInit) => void,
    loadById: (detail: EventDataDataServiceLoadById) => unknown,
  ) {
    this._store = store;
    this._settings = settings;

    this._logger = new Logger('buttress-data-realtime');

    this._dispatchCustomEvent = dispatchCustomEvent;
    this._loadById = loadById;
  }

  connect() {
    if (!this._settings?.endpoint) {
      throw new Error(`Missing setting 'endpoint' while trying to connect to buttress`);
    }
    if (!this._settings?.token) {
      throw new Error(`Missing setting 'token' while trying to connect`);
    }

    const uri = this._settings?.apiPath
      ? `${this._settings.endpoint}/${this._settings.apiPath}`
      : this._settings.endpoint;

    // Calling connect() again replaces the socket rather than leaving the old one open.
    this.disconnect();

    this._logger.debug(`Opening connection to ${uri}`);

    this._report(true);

    try {
      // A connection of its own: socket.io otherwise shares one between every socket on the endpoint, with the options
      // of the first, so a second api path would join with the first's token, and closing either closed both.
      const socket: Socket = io(uri, {
        auth: {
          token: this._settings.token,
        },
        forceNew: true,
      });
      this._socket = socket;
      socket.on('connect', () => this._onConnected());
      socket.on('disconnect', (reason: string) => this._onDisconnected(socket, reason));
      socket.on('connect_error', (err: Error) => this._onConnectError(socket, err));
      this._configureRxEvents();
    } catch (err) {
      this._onDisconnected();
      this._logger.error(err);
    }
  }

  get isOpen(): boolean {
    return Boolean(this._socket);
  }

  disconnect() {
    if (!this._socket) return;

    this._logger.debug(`Closing connection`);
    this._socket.disconnect();
    this._socket = null;
  }

  set _connected(state: boolean) {
    this._isConnected = state;
    this._logger.debug(state ? `Connected` : `Disconnected`);
    this._report(state);
  }

  private _report(state: boolean) {
    this._reported = state;
    this._dispatchCustomEvent('bjs-connection-changed', {
      detail: state,
      bubbles: true,
      composed: true,
    });
  }

  private _onConnected() {
    this._connected = true;
    // Buttress sends no update for a change made before the socket joined, so anything queried before then may be stale,
    // even a query still out, which Buttress may have answered from before then.
    if (this._hasConnected || this._store.hasQueried()) this._resync();
    this._hasConnected = true;
  }

  // Buttress can't replay the updates sent while there was no connection, so cached queries are
  // searched for again, and the app is told so it can reload what it's showing.
  private _resync() {
    this._logger.debug(`Resyncing after a reconnection`);
    this._store.clearQueryMaps();
    this._dispatchCustomEvent('bjs-resync', {
      bubbles: true,
      composed: true,
    });
  }

  // socket.io reconnects after losing the connection, but not after the server closes it, as Buttress does for a token
  // that has been deleted, so that socket is dropped.
  private _onDisconnected(socket?: Socket, reason?: string) {
    this._connected = false;
    if (!socket || socket.active) return;

    if (reason === 'io server disconnect') this._logger.warn(`Buttress closed the realtime connection`);
    this._drop(socket);
  }

  // socket.io tries again after a connection fails, as when Buttress can't be reached, but not after Buttress refuses
  // it, as it does for a token it doesn't know or one used on another app's api path.
  private _onConnectError(socket: Socket, err: Error) {
    if (!socket.active) {
      this._logger.error(`Buttress refused the realtime connection: ${err.message}`);
      this._drop(socket);
    } else if (this._reported !== false) {
      this._logger.warn(`Unable to open the realtime connection, trying again: ${err.message}`);
    }
    if (this._reported !== false) this._connected = false;
  }

  private _drop(socket: Socket) {
    if (this._socket === socket) this._socket = null;
  }

  setLogLevel(level: LogLevel) {
    this._logger.level = level;
  }

  private _configureRxEvents() {
    this._rxEvents.forEach((eventName) => {
      this._socket.on(eventName, (payload: any) => this._handleRxEvent(eventName, payload));
    });
  }

  private _handleRxEvent(type: string, payload: any) {
    this._logger.debug(`RX Event type:${type} `, payload);
    if (type === 'db-activity') {
      this._dbActivity(payload);
    }
  }

  private _dbActivity(payload: any) {
    // Skip our own changes, which are already in the store, but not ones shared from another app.
    if (this._settings.clientSessionId !== payload.data.clientSessionId || payload.data.isSameApp === false) {
      this._parsePayload(payload.data);
    }
  }

  private _parsePayload(data: any) {
    const { response } = data;
    // if (response && typeof response === 'object') {
    //   response.__readonly__ = true;
    // }

    // Buttress sends a core schema's own name (users), which crag stores under its local name (user).
    const schemaName = this._store.localName(data.schemaName);
    if (!schemaName) {
      this._logger.debug(`__parsePayload: No data service for ${data.schemaName}`);
      return;
    }

    const pathSpec = data.pathSpec
      .split('/')
      .map((ps: string) => Camelize(ps, false))
      .filter((s: string) => s && s !== '');
    const path = data.path.split('/').filter((s: string) => s && s !== '');
    const paramsRegex = /:(([a-z]|[A-Z]|[0-9]|[-])+)(?:\(.*?\))?$/;

    const pathStr = path.join('/');

    const params: { [key: string]: string } = {};
    for (let idx = 0; idx < path.length; idx += 1) {
      const pathParamMatches = pathSpec[idx].match(paramsRegex);
      if (pathParamMatches && pathParamMatches[1]) {
        params[pathParamMatches[1]] = path[idx];
      }
    }

    const pathParts: PathParts = {
      collectionName: path[0],
      id: path[1],
    };

    this._logger.debug(`__parsePayload verb:${data.verb}`, pathParts);

    if (data.verb === 'post') {
      if (pathStr.includes('bulk/update')) {
        this._handlePut(schemaName, pathParts, response);
      } else if (pathStr.includes('bulk/delete')) {
        this._handleDelete(schemaName, pathParts, response, true);
      } else {
        this._handlePost(schemaName, response);
      }
    } else if (data.verb === 'put') {
      this._handlePut(schemaName, pathParts, response);
    } else if (data.verb === 'delete') {
      this._handleDelete(schemaName, pathParts, response, false, data.isBulkDelete);
    }
  }

  private _handlePut(schemaName: string, pathParts: PathParts, response: any) {
    this._logger.debug(`_handlePut: start`);
    const responses: Array<any> = Array.isArray(response) ? response : [response];

    // Each result is applied on its own, so one that fails doesn't stop the rest.
    const apply = (id: string, res: unknown) => {
      try {
        this._update(schemaName, pathParts, id, res);
      } catch (err) {
        this._logger.error(`Unable to apply an update to ${schemaName} ${id}:`, err);
      }
    };

    for (let x = 0; x < responses.length; x += 1) {
      const isBulk = responses[x].id && responses[x].results;

      if (isBulk) {
        responses[x].results.forEach((res: any) => apply(responses[x].id, res));
      } else {
        apply(pathParts.id, responses[x]);
      }
    }
  }

  private _handleDelete(
    schemaName: string,
    pathParts: PathParts,
    response: any,
    isBulk: boolean = false,
    clear: boolean = false,
  ) {
    this._logger.debug(`_handleDelete: start`);
    const responses: Array<any> = Array.isArray(response) ? response : [response];

    if (clear || (!isBulk && !pathParts.id)) {
      // DeleteAll
      this._logger.warn(`Clearing store data hasn't been implemented yet`);
    } else if (isBulk) {
      // TODO: Need to get list of the ids that have been deleted from buttress
      for (let x = 0; x < responses.length; x += 1) {
        const entity = this._store.get(`${schemaName}.${responses[x].id}`);
        if (entity) {
          this._store.delete(schemaName, responses[x].id, {
            localOnly: true,
          });
        }
      }
    } else if (pathParts.id) {
      // DeleteSingle
      const entity = this._store.get(`${schemaName}.${pathParts.id}`);
      if (entity) {
        this._store.delete(schemaName, pathParts.id, {
          localOnly: true,
        });
      }
    }

    this._logger.debug(`_handleDelete: end`);
  }

  private _handlePost(schemaName: string, response: any) {
    const responses: Array<any> = Array.isArray(response) ? response : [response];
    this._logger.debug(`_handlePost: start`, responses);

    for (let x = 0; x < responses.length; x += 1) {
      const existing = this._store.get(`${schemaName}.${responses[x].id}`);
      if (existing) {
        // Merged in place, so anything holding the entity sees the update.
        this._store.set(`${schemaName}.${responses[x].id}`, Object.assign(existing, responses[x]), {
          localOnly: true,
        });
        continue;
      }
      // Through create() so the data service knows its cached pages may be missing it.
      this._store.create(schemaName, responses[x], {
        localOnly: true,
      });
    }
  }

  private _update(schemaName: string, pathParts: PathParts, id: string, response: any) {
    const updatePath = this._getUpdatePath(schemaName, id, response.path);
    this._logger.debug(`_update`, updatePath);
    if (updatePath === false) {
      const detail: EventDataDataServiceLoadById = { schemaName, id };
      this._dispatchCustomEvent('dataservice:loadById', {
        detail,
        bubbles: true,
        composed: true,
      });
      Promise.resolve(this._loadById(detail)).catch((err) =>
        this._logger.error(`Unable to load ${schemaName} ${id} after an update to it:`, err),
      );
      return;
    }

    if (response.type === 'scalar') {
      this._logger.debug('updating', updatePath, response.value);
      this._store.set(updatePath, response.value, {
        localOnly: true,
      });
    } else if (response.type === 'scalar-increment') {
      this._logger.debug('updating', updatePath, response.value);
      this._store.set(updatePath, this._store.get(updatePath) + response.value, {
        localOnly: true,
      });
    } else if (response.type === 'vector-add') {
      this._logger.debug('inserting', updatePath, response.value);
      this._store.pushExt(
        updatePath,
        {
          localOnly: true,
        },
        response.value,
      );
    } else if (response.type === 'vector-rm') {
      this._logger.debug('removing', updatePath, response.value);
      this._store.spliceExt(updatePath, response.value.index, response.value.numRemoved, {
        localOnly: true,
      });
    } else if (response.type === 'vector-pull') {
      this._logger.debug('pulling', updatePath, response.value);
      const items = this._store.get(updatePath);
      if (!Array.isArray(items)) return;
      // Last match first so the earlier indexes stay valid.
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i] === response.value) {
          this._store.spliceExt(updatePath, i, 1, {
            localOnly: true,
          });
        }
      }
    }
  }

  private _getUpdatePath(collectionName: string, id: string, path?: string): string | boolean {
    const data = this._store.get(collectionName);
    if (!data) return false;

    const entity = this._store.get(`${collectionName}.${id}`);
    if (!entity) return false;

    let tail: string[] = [];
    if (path) {
      tail = path.split('.');

      if (tail.indexOf('__increment__') !== -1) {
        tail.splice(tail.indexOf('__increment__'), 1);
      }
    }

    return [collectionName, id].concat(tail).join('.');
  }
}
