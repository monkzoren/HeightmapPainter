#pragma once

#include "CoreMinimal.h"
#include "Modules/ModuleInterface.h"
#include "HttpRouteHandle.h"

class IHttpRouter;
class ALandscape;
struct FHttpServerRequest;

/**
 * Serves the Heightmap Painter live link on 127.0.0.1 (see unreal/README.md for the protocol):
 * landscape list and heights out, paint-layer weights and textures in.
 */
class FHeightmapPainterLinkModule : public IModuleInterface
{
public:
	virtual void StartupModule() override;
	virtual void ShutdownModule() override;

	/** (Re)start or stop serving according to the settings. */
	void ApplySettings();

private:
	void Start(int32 InPort);
	void Stop();
	void OnObjectModified(UObject* Object);

	/** Loopback peer, loopback Host header and no browser Origin; otherwise the request is refused. */
	bool IsAllowed(const FHttpServerRequest& Request, FString& OutWhy) const;

	TArray<ALandscape*> Landscapes() const;
	ALandscape* FindLandscape(const FString& Id) const;
	uint32 HashHeights(ALandscape* Landscape) const;

	struct FTrack
	{
		uint32 Hash = 0;
		int32 Revision = 1;
		double LastTouched = -1.0;
		/** When the app last wrote its edit layer. */
		double LastWrite = -10.0;
		bool bHashed = false;
	};

	TSharedPtr<IHttpRouter> Router;
	TArray<FHttpRouteHandle> Routes;
	int32 Port = 0;
	TMap<FString, TArray<uint8>> Blobs;
	TMap<FString, FTrack> Tracks;
	FDelegateHandle ModifiedHandle;
	bool bAnnounced = false;
};
