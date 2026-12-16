var express = require('express');
var cookieParser = require('cookie-parser');
var session = require('express-session');
var MongoStore = require('connect-mongo').default;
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
	NEW_GOOGLE_CLIENT_ID = process.env.NEW_GOOGLE_CLIENT_ID,
	SESSION_SECRET = process.env.SESSION_SECRET,
	isProduction = process.env.NODE_ENV !== 'development';

// How long someone stays logged in without using the site. Every request
// renews it, so regular players effectively never have to log in again.
var SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days

if (!SESSION_SECRET) {
	console.log('WARNING: SESSION_SECRET is not set; using the legacy built-in secret.');
	SESSION_SECRET = 'Sho0bd0obe3do0w4h';
}

var MongoClient = require('mongodb').MongoClient;
var ObjectId = require('mongodb').ObjectId;
var dbName = process.env.DB_NAME || 'heroku_app22202560_copy';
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

// --- Database ---

// One shared client for the whole process. The driver keeps a connection pool
// and reconnects on its own, so there is no need to connect per request.
var clientPromise = null;

function getClient() {
	if (!clientPromise) {
		var client = new MongoClient(mongoUri, {
			// Fail fast (well inside Heroku's 30s router timeout) so a broken
			// connection shows up as a logged 500 instead of a hanging request.
			serverSelectionTimeoutMS: 5000
		});
		clientPromise = client.connect().catch(function (err) {
			clientPromise = null; // let the next request try again
			throw err;
		});
	}
	return clientPromise;
}

function getCollection() {
	return getClient().then(function (client) {
		return client.db(dbName).collection(collectionName);
	});
}

// The session store only accepts a single connection attempt, so give it a
// promise that keeps retrying until the database is reachable.
var sessionStoreReady = false;

function getClientWithRetry() {
	return getClient().catch(function (err) {
		console.log('Session store: database not reachable yet, retrying in 5s.', err.message);
		return new Promise(function (resolve) {
			setTimeout(resolve, 5000);
		}).then(getClientWithRetry);
	});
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

if (isProduction) {
	app.use(enforce.HTTPS({ trustProtoHeader: true })); // must be first
	app.enable('trust proxy'); // so secure cookies work behind Heroku's router
}
app.use(logfmt.requestLogger());
app.use(cookieParser());
// Some characters are over 1 MB (largest ~1.05 MB; 226 are over Express 4's
// 100 KB default), so allow plenty of room below MongoDB's 16 MB cap.
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
// Sessions live in MongoDB, so logins survive restarts and deploys. MongoDB
// removes expired sessions itself (TTL index on `expires`).
var sessionStore = MongoStore.create({
	clientPromise: getClientWithRetry().then(function (client) {
		sessionStoreReady = true;
		return client;
	}),
	dbName: dbName,
	collectionName: 'sessions',
	touchAfter: 24 * 60 * 60 // write an unchanged session back at most once a day
});

var sessionMiddleware = session({
	name: 'sheet_session',
	secret: SESSION_SECRET,
	store: sessionStore,
	resave: false,
	saveUninitialized: false,
	rolling: true, // every response renews the 30 days
	cookie: {
		maxAge: SESSION_MAX_AGE,
		httpOnly: true,
		secure: isProduction,
		sameSite: 'lax'
	}
});

// Only routes that need to know who is logged in get sessions, so static
// files never wait on the database.
function sessionReady(req, res, next) {
	if (!sessionStoreReady) {
		return res.sendStatus(503); // shown as an error banner, not as a logout
	}
	next();
}

['/api', '/collections', '/auth', '/logout'].forEach(function (path) {
	app.use(path, sessionReady);
	app.use(path, sessionMiddleware);
	app.use(path, passport.initialize());
	app.use(path, passport.session());
});

// The `sheetuser` cookie only tells the app who is logged in, for display and
// for its character list query. It holds no secret: the server always goes by
// the session. It lasts as long as the session.
function setUserCookie(res, user) {
	res.cookie('sheetuser', JSON.stringify(_.omit(user, ['token', '_raw', '_json'])), {
		maxAge: SESSION_MAX_AGE,
		secure: isProduction,
		sameSite: 'lax'
	});
}

// Log out and clear the cookies. passport removes the old session from the
// database and starts a fresh one; that one is discarded too, so nothing is
// stored and no new session cookie is sent. Only for a signed-in user:
// passport saves the session first, which would otherwise store an empty
// session for every anonymous request.
function clearLogin(req, res, done) {
	res.clearCookie('sheetuser');
	res.clearCookie('sheet_session');
	if (!req.session || !req.isAuthenticated()) {
		return done();
	}
	req.logout(function (err) {
		if (err) {
			return done(err);
		}
		req.session.destroy(done);
	});
}

// Log the user in. passport starts a fresh session (a new session id, so a
// session id from before login can't be reused) and saves it.
function startSession(req, user) {
	return new Promise(function (resolve, reject) {
		req.login(user, function (err) {
			return err ? reject(err) : resolve();
		});
	});
}

function googleUser(payload) {
	return {
		provider: 'google',
		id: payload.sub,
		displayName: payload.name,
		name: {
			givenName: payload.given_name,
			familyName: payload.family_name
		},
		emails: [{ value: payload.email }],
		email: payload.email,
		avatar: payload.picture
	};
}

function authCallbackHandler(req, res) {
	// write out the user profile into a cookie for the app
	var user = _.omit(req.user, ['_raw', '_json']);
	setUserCookie(res, user);
	// redirect to app's home
	//res.redirect(appFolder); MYSTERIOUS BUG
	res.redirect('/redirect.html'); // hacky workaround
}

// --- Helper Functions ---

// Sets req.verifiedUser ({ id, provider }) to the identity that was actually
// verified, so routes never have to trust ids from the cookie or the body.
//
// Normally that is the session. Until everyone has a session, a still-valid
// Google token in the old-style cookie is accepted once and turned into one.
function ensureAuthenticated(req, res, next) {
	if (req.isAuthenticated() && req.user && req.user.id !== undefined && req.user.id !== null) {
		req.verifiedUser = { id: String(req.user.id), provider: req.user.provider };
		return next();
	}

	verifyGoogleUser(req)
		.then(function (ticket) {
			var user = googleUser(ticket.getPayload());
			return startSession(req, user).then(function () {
				setUserCookie(res, user);
				console.log('SESSION CREATED FROM LEGACY GOOGLE TOKEN');
				return { id: user.id, provider: 'google' };
			});
		}, function () {
			return null;
		})
		.then(function (verifiedUser) {
			if (verifiedUser) {
				req.verifiedUser = verifiedUser;
				return next();
			}
			clearLogin(req, res, function (err) {
				if (err) {
					return next(err);
				}
				res.sendStatus(401);
			});
		})
		.catch(next)
	;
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

// Google Identity Services hands the browser an ID token; the browser posts
// it here once, and we verify it and start a session.
app.post('/auth/google', function (req, res, next) {
	var credential = req.body && req.body.credential;
	if (!credential) {
		return res.sendStatus(400);
	}
	oAuth2Client.verifyIdToken({ idToken: credential, audience: NEW_GOOGLE_CLIENT_ID })
		.then(function (ticket) {
			var payload = ticket.getPayload();
			if (!payload || !payload.sub) {
				throw new Error('No user ID.');
			}
			var user = googleUser(payload);
			return startSession(req, user).then(function () {
				setUserCookie(res, user);
				res.send(_.pick(user, ['id', 'provider', 'displayName']));
			});
		}, function (err) {
			console.log('GOOGLE SIGN-IN REJECTED', err.message);
			res.sendStatus(401);
		})
		.catch(next);
});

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
		res.sendStatus(401);
		return null;
	}
	if (!ObjectId.isValid(req.params.id)) {
		res.sendStatus(404);
		return null;
	}
	const doc = await col.findOne(
		{ _id: new ObjectId(req.params.id) },
		{ projection: { user: 1 } }
	);
	if (!doc) {
		res.sendStatus(404);
		return null;
	}
	if (!isOwner(doc.user, user)) {
		res.sendStatus(403);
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
		return res.sendStatus(400);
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
			return res.sendStatus(403);
		}
		query(async (col) => {
			const r = await col.insertOne(req.body);
			res.status(201).send({ ...req.body, _id: r.insertedId });
		}, next);
	} else {
		res.sendStatus(401);
	}
});

// Read
app.get(apiBase + '/characters/:id', function (req, res, next) { // this call doesn't require auth to allow for statblock sharing
	if (!ObjectId.isValid(req.params.id)) {
		return res.sendStatus(404);
	}
	query(async (col) => {
		const doc = await col.findOne({ _id: new ObjectId(req.params.id) });
		if (doc) {
			res.send(doc);
		} else {
			res.sendStatus(404);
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
			return res.sendStatus(400);
		}
		const updated = await col.findOneAndUpdate(
			{ _id: doc._id, user: doc.user },
			{ $set: changes },
			{ returnDocument: 'after' },
		);
		if (updated) {
			res.send(updated);
		} else {
			res.sendStatus(409); // owner changed between the check and the update
		}
	}, next);
});

// Update Comments
app.patch(apiBase + '/characters/:id/comment', ensureAuthenticated, function (req, res, next) {
	if (req.body.user && req.body.user.id) {
		if (!ObjectId.isValid(req.params.id)) {
			return res.sendStatus(404);
		}
		query(async (col) => {
			const { comments } = req.body;
			const updated = await col.findOneAndUpdate(
				{ _id: new ObjectId(req.params.id) },
				{ $set: { comments } },
				{ returnDocument: 'after' },
			);
			if (updated) {
				res.send(updated);
			} else {
				res.sendStatus(404);
			}
		}, next);
	} else {
		res.sendStatus(401);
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
		res.sendStatus(204); // (No Content)
	}, next);
});

// --- App Routes ---

app.get('/logout', function (req, res, next) {
	clearLogin(req, res, function (err) {
		if (err) {
			return next(err);
		}
		res.redirect(appFolder);
	});
});

app.use('/pathfinder_dev', express.static('app/'));
app.use('/pathfinder', express.static('dist/'));
app.use('/', express.static('public/'));

// --- Server Listening ---

app.listen(port, function () {
	console.log('Listening on ' + port);
});
