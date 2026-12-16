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

function ensureAuthenticated(req, res, next) {
	verifyGoogleUser(req)
		.then(function (ticket) {
			console.log('SUCCESSFUL GOOGLE TOKEN VERIFICATION', ticket);
			return next();
		})
		.catch(function (err) {
			if (err) {
				console.log('UNSUCCESSFUL GOOGLE TOKEN VERIFICATION', err);
			}
			if (req.isAuthenticated()) {
				console.log('SUCCESSFUL LEGACY VERIFICATION', req.cookies.sheetuser);
				return next();
			} else {
				console.log('UNAUTHORIZED', req.cookies.sheetuser);
				req.logout();
				res.clearCookie('sheetuser');
				res.send(401);
			}
		})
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
app.put(apiBase + '/characters/:id', ensureAuthenticated, function (req, res, next) {
	if (req.body.user && req.body.user.id) {
		query(async (col) => {
			// Currently logged in user's information gets pulled from sheetuser cookie
			const user = JSON.parse(req.cookies.sheetuser);
			const { id: userId, provider: userProvider } = user;
			// The user associated with the character in question is set on req.body
			// when we call 'angular.extend'
			const { id: creatorId, provider: creatorProvider } = req.body.user;
			// Diff the ID's (and the providers, to be safe) to see if there's a discrepency
			if (userId.toString() !== creatorId.toString() || userProvider !== creatorProvider) {
				return res.send(403);
			}
			const r = await col.findOneAndUpdate(
				{ _id: new ObjectId(req.params.id) },
				{ $set: req.body },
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
	if (!ObjectId.isValid(req.params.id)) {
		return res.send(404);
	}
	let user;
	try {
		user = JSON.parse(req.cookies.sheetuser);
	} catch (err) {
		return res.send(401);
	}
	if (!user || user.id === undefined || user.id === null) {
		return res.send(401);
	}
	query(async (col) => {
		const doc = await col.findOne(
			{ _id: new ObjectId(req.params.id) },
			{ projection: { user: 1 } }
		);
		if (!doc) {
			return res.send(404);
		}
		const owner = doc.user || {};
		if (owner.id === undefined || owner.id === null ||
			owner.id.toString() !== user.id.toString() ||
			owner.provider !== user.provider) {
			return res.send(403);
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
