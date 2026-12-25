import app from '../server.js';
export default function handler(req,res){
 const pathname=(req.url||'').split('?')[0];
 if(pathname==='/api/exora.js') req.url='/api';
 return app(req,res);
}
