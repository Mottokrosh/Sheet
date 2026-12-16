// Node >= 12 removed `res._headers`, which express 3's bundled `send` still
// reads when handling conditional requests (If-Modified-Since / If-None-Match).
// Without this shim any cached browser reload of a static file crashes the process.
var http = require('http');
if (!Object.getOwnPropertyDescriptor(http.ServerResponse.prototype, '_headers')) {
	Object.defineProperty(http.ServerResponse.prototype, '_headers', {
		configurable: true,
		get: function () { return this.getHeaders(); }
	});
}

var express = require('express');
var session = require('express-session');
var MemoryStore = require('memorystore')(session);
var logfmt = require('logfmt');
var _ = require('underscore');
var { OAuth2Client } = require('google-auth-library');
var enforce = require('express-sslify');
var app = express();

var mongoUri = process.env.DB_URI,
	port = Number(process.env.PORT || 5000),
	host = process.env.HOST,
	appFolder = process.env.APP_FOLDER,
	GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID,
	GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET,
	NEW_GOOGLE_CLIENT_ID = process.env.NEW_GOOGLE_CLIENT_ID;

var MongoClient = require('mongodb').MongoClient;
var ObjectId = require('mongodb').ObjectId;
var dbName = 'heroku_app22202560_copy';
var collectionName = 'characters';

var oAuth2Client = new OAuth2Client(NEW_GOOGLE_CLIENT_ID);

async function verifyGoogleUser(req) {
	try {
		const user = JSON.parse(req.cookies.sheetuser);
		if (!user) {
			throw new Error('No user.');
		}
		const ticket = await oAuth2Client.verifyIdToken({
			idToken: user.token,
			audience: process.env.NEW_GOOGLE_CLIENT_ID,
		});
		const payload = ticket.getPayload();
		if (!payload) {
			throw new Error('No payload.');
		}
		const userid = payload['sub'];
		if (!userid) {
			throw new Error('No user ID.');
		}
		const idMatches = userid === user.id;
		if (!idMatches) {
			throw new Error('ID mismatch.');
		}
		return ticket;
	} catch (e) {
		return Promise.reject(e);
	}
}

// --- Passport ---

var passport = require('passport'),
	GitHubStrategy = require('passport-github').Strategy;

passport.serializeUser(function (user, done) {
	done(null, user);
});

passport.deserializeUser(function (obj, done) {
	done(null, obj);
});

passport.use(new GitHubStrategy({
	clientID: GITHUB_CLIENT_ID,
	clientSecret: GITHUB_CLIENT_SECRET,
	callbackURL: host + '/auth/github/callback'
},
function (accessToken, refreshToken, profile, done) {
	process.nextTick(function () {
		return done(null, profile);
	});
}));

// --- Configuration ---

if (process.env.NODE_ENV !== 'development') {
	app.use(enforce.HTTPS({ trustProtoHeader: true })); // must be first
}
app.use(logfmt.requestLogger());
app.use(express.cookieParser());
app.use(express.json()); // this, urlencoded, and multipart supercede bodyParser
app.use(express.urlencoded());
app.use(express.multipart());
app.use(express.methodOverride());
app.use(session({
	name: 'node_session',
	cookie: { maxAge: 86400000 },
	store: new MemoryStore({
		checkPeriod: 3600000 // prune expired entries every 1h
	}),
	secret: 'Sho0bd0obe3do0w4h',
	saveUninitialized: false,
	resave: true
}));
app.use(passport.initialize());
app.use(passport.session());

function authCallbackHandler(req, res) {
	// write out the user profile into a cookie for the app
	var user = _.omit(req.user, ['_raw', '_json']);
	res.cookie('sheetuser', JSON.stringify(user));
	// redirect to app's home
	//res.redirect(appFolder); MYSTERIOUS BUG
	res.redirect('/redirect.html'); // hacky workaround
}

// --- Helper Functions ---

// Sets req.verifiedUser ({ id, provider }) to the identity that was actually
// verified, so routes never have to trust ids from the cookie or the body.
function ensureAuthenticated(req, res, next) {
	verifyGoogleUser(req)
		.then(function (ticket) {
			return { id: ticket.getPayload().sub, provider: 'google' };
		}, function (err) {
			if (err) {
				console.log('UNSUCCESSFUL GOOGLE TOKEN VERIFICATION', err.message);
			}
			if (req.isAuthenticated() && req.user && req.user.id !== undefined) {
				return { id: String(req.user.id), provider: req.user.provider };
			}
			return null;
		})
		.then(function (verifiedUser) {
			if (verifiedUser) {
				req.verifiedUser = verifiedUser;
				return next();
			}
			console.log('UNAUTHORIZED');
			req.logout();
			res.clearCookie('sheetuser');
			res.send(401);
		})
		.catch(next)
	;
}

// One shared client for the whole process. The driver keeps a connection pool
// and reconnects on its own, so there is no need to connect per request.
var clientPromise = null;

function getCollection() {
	if (!clientPromise) {
		var client = new MongoClient(mongoUri, {
			useNewUrlParser: true,
			useUnifiedTopology: true,
			// Fail fast (well inside Heroku's 30s router timeout) so a broken
			// connection shows up as a logged 500 instead of a hanging request.
			serverSelectionTimeoutMS: 5000
		});
		clientPromise = client.connect().catch(function (err) {
			clientPromise = null; // let the next request try again
			throw err;
		});
	}
	return clientPromise.then(function (client) {
		return client.db(dbName).collection(collectionName);
	});
}

async function query(cb, next) {
	try {
		const col = await getCollection();
		await cb(col);
	} catch (err) {
		console.log(err.stack);
		return next(err);
	}
}

// --- Auth Routes ---

app.get('/auth/github', passport.authenticate('github'));

app.get('/auth/github/callback',
	passport.authenticate('github', { failureRedirect: appFolder + '/#/login' }),
	authCallbackHandler
);

// --- Ownership ---

// The logged-in user, as verified by ensureAuthenticated.
function verifiedUser(req) {
	return req.verifiedUser || null;
}

function isOwner(owner, user) {
	return !!owner && owner.id !== undefined && owner.id !== null &&
		owner.id.toString() === user.id.toString() &&
		owner.provider === user.provider;
}

// Load a character's owner and check it against the logged-in user.
// Sends 401/403/404 itself and resolves to null, or resolves to the doc.
async function findOwnedCharacter(col, req, res) {
	const user = verifiedUser(req);
	if (!user) {
		res.send(401);
		return null;
	}
	if (!ObjectId.isValid(req.params.id)) {
		res.send(404);
		return null;
	}
	const doc = await col.findOne(
		{ _id: new ObjectId(req.params.id) },
		{ projection: { user: 1 } }
	);
	if (!doc) {
		res.send(404);
		return null;
	}
	if (!isOwner(doc.user, user)) {
		res.send(403);
		return null;
	}
	return doc;
}

// --- API Routes ---

var apiBase = '/api/v1';

app.get(apiBase, ensureAuthenticated, function (req, res) {
	res.send('This is the API service.');
});

// Read All
app.get(apiBase + '/characters', ensureAuthenticated, function (req, res, next) {
	let q, f;
	try {
		q = JSON.parse(req.query.q.replace(/@\$/g, '$'));
		f = JSON.parse(req.query.f);
	} catch (err) {
		return res.send(400);
	}

	query(async (col) => {
		const docs = await col.find(
			q,
			{
				projection: f,
				sort: [['_id', -1]]
			}
		).toArray();
		res.send(docs);
	}, next);
});

// Create
app.post(apiBase + '/characters', ensureAuthenticated, function (req, res, next) {
	// require a user object in the body minimally
	if (req.body.user && req.body.user.id) {
		// the new character must belong to whoever is logged in
		if (!isOwner(req.body.user, verifiedUser(req))) {
			return res.send(403);
		}
		query(async (col) => {
			const r = await col.insertOne(req.body);
			res.status(201).send(r.ops[0]);
		}, next);
	} else {
		res.send(401);
	}
});

// Read
app.get(apiBase + '/characters/:id', function (req, res, next) { // this call doesn't require auth to allow for statblock sharing
	if (!ObjectId.isValid(req.params.id)) {
		return res.send(404);
	}
	query(async (col) => {
		const doc = await col.findOne({ _id: new ObjectId(req.params.id) });
		if (doc) {
			res.send(doc);
		} else {
			res.send(404);
		}
	}, next);
});

// Update
// Ownership is checked against the stored character, never against the
// user object the client sends, and an update can never change the owner.
app.put(apiBase + '/characters/:id', ensureAuthenticated, function (req, res, next) {
	query(async (col) => {
		const doc = await findOwnedCharacter(col, req, res);
		if (!doc) {
			return;
		}
		const changes = _.omit(req.body, ['_id', 'user']);
		if (_.isEmpty(changes)) {
			return res.send(400);
		}
		const r = await col.findOneAndUpdate(
			{ _id: doc._id, user: doc.user },
			{ $set: changes },
			{ returnOriginal: false },
		);
		if (r.value) {
			res.send(r.value);
		} else {
			res.send(409); // owner changed between the check and the update
		}
	}, next);
});

// Update Comments
app.patch(apiBase + '/characters/:id/comment', ensureAuthenticated, function (req, res, next) {
	if (req.body.user && req.body.user.id) {
		query(async (col) => {
			const { comments } = req.body;
			const current = await col.findOne({ _id: new ObjectId(req.params.id) });
			const updated = { ...current, comments };
			const r = await col.findOneAndUpdate(
				{ _id: new ObjectId(req.params.id) },
				{ $set: updated },
				{ returnOriginal: false },
			);
			if (r.value) {
				res.send(r.value);
			} else {
				res.send(404);
			}
		}, next);
	} else {
		res.send(401);
	}
});

// Delete
// Only the logged-in owner may delete a character. (The app itself soft-deletes
// via PUT with status "deleted"; this endpoint is not called by the frontend.)
app.delete('/collections/characters/:id', ensureAuthenticated, function(req, res, next) {
	query(async (col) => {
		const doc = await findOwnedCharacter(col, req, res);
		if (!doc) {
			return;
		}
		await col.deleteOne({ _id: doc._id });
		res.send(204); // (No Content)
	}, next);
});

// --- App Routes ---

app.get('/logout', function (req, res){
	req.logout();
	res.clearCookie('sheetuser');
	res.redirect(appFolder);
});

app.use('/pathfinder_dev', express.static('app/'));
app.use('/pathfinder', express.static('dist/'));
app.use('/', express.static('public/'));

// --- Server Listening ---

app.listen(port, function () {
	console.log('Listening on ' + port);
});
