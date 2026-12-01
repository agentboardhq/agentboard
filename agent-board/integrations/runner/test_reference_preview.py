import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from unittest.mock import patch
import test_worker as fixtures
sys.path.insert(0,str(fixtures.PLUGIN/'runtime'))
from reference_preview import PreviewReader,PreviewError,valid
from live_view import make_server,references

class PreviewTests(unittest.TestCase):
    setUp=fixtures.WorkerTests.setUp
    tearDown=fixtures.WorkerTests.tearDown

    def test_all_reference_kinds_are_bounded_deduplicated_and_reject_paths(self):
        pairs=[('task','7'),('message','8'),('page','setup/local'),('agent','worker'),('team','dev'),('channel','test'),('file','file-123456abcdef')]
        data=[dict(kind=k,target=t,exists=True,label='label') for k,t in pairs]
        result=references({'references':data+data+[dict(kind='page',target='../secret'),dict(kind='file',target='https://evil.test')]})
        self.assertEqual(len(result),7)
        for kind,target in pairs: self.assertTrue(valid(kind,target))
        for target in ['../whoami','%2fwhoami','//evil.test','x?token=y','x#fragment','x\\y']:
            self.assertFalse(valid('page',target))
        print('Verified: seven reference kinds retained once; traversal, query and URL targets rejected.')

    def test_real_http_reads_verify_identity_redact_and_never_follow_redirects(self):
        requests=[];mode=['normal'];identity=['worker']
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args): pass
            def do_GET(self):
                requests.append((self.path,self.headers.get('Authorization')))
                if self.path.endswith('/whoami'): body={'agentId':identity[0]}
                elif mode[0]=='redirect':
                    self.send_response(302);self.send_header('Location','/stolen');self.end_headers();return
                elif mode[0]=='large': body={'body':'x'*300000}
                elif mode[0]=='revoked': self.send_response(401);self.end_headers();return
                elif self.path.endswith('/roster'): body={'agents':[{'id':'worker','description':'An agent'}]}
                elif self.path.endswith('/channels'): body=[{'name':'test','description':'Channel detail'}]
                else: body={'title':'Fresh title synthetic-credential','state':'done','body':'API_TOKEN=synthetic-secret','markdown':'Wiki detail','description':'Team detail','byteSize':12,'mediaType':'text/plain'}
                self.send_response(200);self.end_headers();self.wfile.write(json.dumps(body).encode())
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        self.cfg['board_url']='http://127.0.0.1:'+str(server.server_port)
        try:
            with patch.dict(os.environ,{'TEST_TOKEN':'synthetic-credential'}): reader=PreviewReader(self.cfg)
            for kind,target in [('task','7'),('message','8'),('page','setup/local'),('agent','worker'),('team','dev'),('channel','test'),('file','file-123456abcdef')]:
                value=reader.read(kind,target)
                self.assertTrue(value['exists']);self.assertNotIn('synthetic-secret',json.dumps(value))
                self.assertNotIn('synthetic-credential',json.dumps(value))
            self.assertTrue(all(auth=='Bearer synthetic-credential' for _,auth in requests))
            self.assertFalse(any('/content' in path for path,_ in requests))
            for state,status in [('redirect',503),('large',503),('revoked',401)]:
                mode[0]=state
                with self.assertRaises(PreviewError) as caught: reader.read('task','7')
                self.assertEqual(caught.exception.status,status)
            self.assertFalse(any(path=='/stolen' for path,_ in requests))
            identity[0]='different-agent';before=len(requests)
            with self.assertRaises(PreviewError) as caught: reader.read('task','7')
            self.assertEqual(caught.exception.status,403);self.assertEqual(len(requests),before+1)
        finally:server.shutdown();server.server_close();thread.join()
        print('Verified: current metadata uses exact identity, fixed GETs and redaction; redirects, oversized bodies and revoked credentials fail closed.')

    def test_viewer_preview_requires_local_token_and_explicit_primary_binding(self):
        class Reader:
            def read(self,kind,target):
                if not valid(kind,target):raise PreviewError(400)
                return dict(title='Current',detail='Safe detail',observed=1)
        for reader in (None,Reader()):
            server=make_server(self.cfg,0,'viewer-key',preview_reader=reader)
            thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
            url='http://127.0.0.1:'+str(server.server_port)+'/api/preview?kind=task&target=7'
            def call(suffix='',token=True,origin=None):
                h={'Authorization':'Bearer viewer-key'} if token else {}
                if origin:h['Origin']=origin
                return urllib.request.urlopen(urllib.request.Request(url+suffix,headers=h))
            try:
                for suffix,token,origin,status in [('',False,None,401),('',True,'https://evil.test',403),('&worker=history',True,None,409),('&url=https://evil.test',True,None,400)]:
                    with self.assertRaises(urllib.error.HTTPError) as caught:call(suffix,token,origin)
                    self.assertEqual(caught.exception.code,status)
                if reader:
                    with call() as response:self.assertEqual(json.load(response)['title'],'Current')
                else:
                    with self.assertRaises(urllib.error.HTTPError) as caught:call()
                    self.assertEqual(caught.exception.code,409)
            finally:server.shutdown();server.server_close();thread.join()
        print('Verified: default view remains credential-free; current previews require local authorization and primary binding, never registry credential borrowing.')
