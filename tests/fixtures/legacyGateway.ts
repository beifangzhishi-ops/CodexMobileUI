import http from 'node:http';
import { createGateway } from '../../gateway/main';
import { createHttpHandler } from './legacyHttp';
import { OAuthStore } from './legacyOAuth';

// Historical protocol tests retain the real relay and token implementation,
// but this fixture is not compiled into the production host bundle.
export function createLegacyGateway(config:{upstream:string;stateFile:string;publicOrigin:string;redirectUri:string;secret:string;listenPort:number}) {
  const oauth=new OAuthStore(config.secret,config.redirectUri,config.stateFile);
  return createGateway({upstream:config.upstream,stateFile:config.stateFile,privatePort:0},{
    port:config.listenPort,createServer:append=>http.createServer(createHttpHandler(oauth,config.publicOrigin,()=>{},append)),
    readCredential:value=>value&&typeof value==='object'&&(value as {type?:unknown}).type==='authenticate'&&typeof (value as {accessToken?:unknown}).accessToken==='string'?(value as {accessToken:string}).accessToken:null,
    verify:credential=>oauth.verify(credential),
  });
}
